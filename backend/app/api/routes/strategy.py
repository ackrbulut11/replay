"""
Strateji API Routes.

CRUD endpointleri ve strateji değerlendirme.
İş mantığı strategy_engine ve rule engine'de (RULES.md #9).
"""

from __future__ import annotations

import logging
import threading
import time

from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

import pandas as pd
from fastapi import APIRouter, BackgroundTasks, HTTPException, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database.postgres import get_db, SessionLocal
from app.database.models import User
from app.auth.dependencies import get_current_user
from app.data.loader import loader as shared_loader, lookback_start_for_bars
from app.utils.time import utc_now
from app.engines.scanner_engine import ScannerEngine
from app.engines.evaluation_cache import compute_evaluation_fingerprint
from app.engines.execution import PositionSizing
from app.engines.strategy_repository import StrategyRepository
from app.engines.strategy_engine import (
    MultiTimeframeDataError,
    StrategyEngine,
    portfolio_from_batch,
)
from app.indicators.registry import IndicatorRegistry
from app.core.errors import AppHTTPException, symbol_not_found_error
from app.data.providers.base import SymbolNotFoundError
from app.core.security import RateLimiter
from app.rules.templates import list_templates
from app.rules.validation import StrategyValidationError
from app.rules.strategy_models import (
    BatchEvaluateRequest,
    EvaluateRequest,
    EvaluateResponse,
    SaveScanRequest,
    SignalResult,
    StrategyCreateRequest,
    StrategyUpdateRequest,
)

# Strateji testinde (tekli/toplu) izin verilen azami mum sayısı.
MAX_LIMIT_BARS = 10000
# Toplu taramada ara sonuçların veritabanına yazılma aralığı. Arayüz durumu
# birkaç saniyede bir soruyor; daha sık yazmak kimsenin görmediği bir iş.
SCAN_WRITE_INTERVAL_SECONDS = 1.0
logger = logging.getLogger(__name__)


class ImportEvaluationsRequest(BaseModel):
    """Tarayıcıda kalmış eski test geçmişinin tek seferlik aktarımı."""

    items: List[Dict[str, Any]] = Field(default_factory=list, max_length=100)


router = APIRouter(prefix="/strategy", tags=["strategy"])

# Singleton instance'lar (durum tutmazlar; veritabanı oturumu her istekte verilir)
_engine = StrategyEngine()      # değerlendirme (DB'ye dokunmaz)
_repo = StrategyRepository()    # strateji CRUD + tekli test geçmişi
_scanner = ScannerEngine()
# Paylasilan tek ornek: her route kendi DataLoader()'ini yaratinca RAM
# onbellegi kopyalaniyor ve parquet kilitleri ayri ayri calisip ise
# yaramiyordu (bkz. data/loader.py sonundaki not).
_loader = shared_loader
_evaluate_rate_limiter = RateLimiter(
    max_requests=30,
    window_seconds=60,
    detail="Çok fazla strateji değerlendirmesi. Lütfen biraz sonra tekrar deneyin.",
)
_batch_rate_limiter = RateLimiter(
    max_requests=12,
    window_seconds=60,
    detail="Çok fazla toplu tarama başlatıldı. Lütfen biraz sonra tekrar deneyin.",
)
# DNS/sağlayıcı katmanında çalışan bir Python thread'i zorla sonlandırılamaz.
# En fazla dört tarama sağlayıcı işi aynı anda çalışabilir; zaman aşımına uğrayan
# iş gerçekten dönene kadar slotu bırakmaz ve süreçte sınırsız thread birikmez.
_provider_job_slots = threading.BoundedSemaphore(4)


def get_owned_strategy(
    strategy_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    """
    Yol parametresindeki stratejiyi yalnızca sahibi için döndürür.

    Sahibi olmayan bir istek 403 değil 404 alır: 403, başkasına ait bir
    stratejinin var olduğunu sızdırırdı.
    """
    strategy = _repo.get_strategy(db, strategy_id, current_user.id)
    if strategy is None:
        raise HTTPException(status_code=404, detail=f"Strateji bulunamadı: {strategy_id}")
    return strategy



@router.get("/list")
def list_strategies(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Yalnızca giriş yapan kullanıcının stratejilerini listeler."""
    strategies = _repo.list_strategies(db, current_user.id)
    return {"strategies": strategies, "count": len(strategies)}


@router.get("/indicators")
def get_available_indicators():
    """Kullanılabilir indikatör listesini döndürür."""
    indicators = IndicatorRegistry.list_indicators()
    return {"indicators": indicators}


@router.get("/templates")
def get_strategy_templates():
    """Hazır strateji şablonlarını döndürür.

    Boş bir editörden başlamak, kullanıcıyı hem DSL'i hem hangi kuralın
    anlamlı olduğunu aynı anda çözmeye zorluyordu. Şablonlar kopyalanıp
    düzenlenecek çalışır başlangıç noktalarıdır.

    Not: `/{strategy_id}` yolundan ÖNCE tanımlı olmalı, yoksa yol parametresi
    "templates" kelimesini strateji kimliği sanar.
    """
    return {"templates": list_templates()}


# ─── Tekli Test Geçmişi ──────────────────────────────────────────────────────
#
# DİKKAT: Bu uçlar "/{strategy_id}" yolundan ÖNCE tanımlanmalıdır; aksi halde
# yol parametresi "evaluations" kelimesini strateji ID'si sanıp bunları yutar.


@router.get("/evaluations")
def list_evaluations(
    strategy_id: Optional[str] = Query(
        None, min_length=1, max_length=64,
        description="Yalnızca bu stratejinin kayıtları (verilmezse tümü — eski davranış)",
    ),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Kullanıcının tekli test geçmişini döndürür.

    Her kayıt sonucun tamamını (sinyaller dahil) taşıdığı için yanıt büyük:
    10.000 mumluk bir test ≈32 KB, kullanıcı başına 30 kayıt. Tarayıcı sekmesi
    yalnızca bir stratejinin kayıtlarını gösterdiği için ``strategy_id``
    filtresi sunucuda uygulanır.
    """
    items = _repo.list_evaluations(db, current_user.id, strategy_id=strategy_id)
    return {"evaluations": items, "count": len(items)}


@router.post("/evaluations/import")
def import_evaluations(
    request: ImportEvaluationsRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Tarayıcıda kalmış eski geçmişi bir kez veritabanına aktarır.

    Yalnızca sunucuda hiç kayıt yokken çağrılması beklenir; var olan kayıtların
    üzerine yazmamak için sunucu doluysa hiçbir şey yapılmaz.
    """
    if _repo.list_evaluations(db, current_user.id):
        return {"message": "Geçmiş zaten mevcut, aktarım yapılmadı", "imported": 0}

    imported = 0
    for item in request.items:
        req = item.get("request") or {}
        result = item.get("result")
        if not result or not req.get("symbol"):
            continue
        # Stratejinin hâlâ var ve kullanıcıya ait olduğunu doğrula.
        if _repo.get_strategy(db, item.get("strategy_id", ""), current_user.id) is None:
            continue
        _repo.save_evaluation(
            db=db,
            user_id=current_user.id,
            strategy_id=item["strategy_id"],
            strategy_name=item.get("strategy_name", ""),
            request=req,
            result=result,
        )
        imported += 1

    return {"message": "Geçmiş aktarıldı", "imported": imported}


@router.delete("/evaluations")
def clear_evaluations(
    strategy_id: Optional[str] = Query(None, description="Yalnızca bu stratejinin kayıtlarını sil"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Test geçmişini temizler."""
    deleted = _repo.clear_evaluations(db, current_user.id, strategy_id)
    return {"message": "Test geçmişi temizlendi", "deleted": deleted}


@router.delete("/evaluations/{evaluation_id}")
def delete_evaluation(
    evaluation_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Tek bir test kaydını siler (yalnızca sahibi)."""
    if not _repo.delete_evaluation(db, evaluation_id, current_user.id):
        raise HTTPException(status_code=404, detail=f"Test kaydı bulunamadı: {evaluation_id}")
    return {"message": "Test kaydı silindi", "evaluation_id": evaluation_id}


# ─── Strateji Detayı ─────────────────────────────────────────────────────────


@router.get("/{strategy_id}")
def get_strategy(strategy: dict = Depends(get_owned_strategy)):
    """Strateji detayını döndürür (yalnızca sahibi)."""
    return strategy


@router.post("")
def create_strategy(
    request: StrategyCreateRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Yeni strateji oluşturur. Sahip, token'daki kullanıcıdır."""
    try:
        strategy = _repo.create_strategy(db, request, user_id=current_user.id)
    except StrategyValidationError as e:
        db.rollback()
        # Maddeler ayri ayri donuluyor ki arayuz hepsini birden gosterebilsin.
        raise HTTPException(
            status_code=422, detail={"message": "Strateji geçersiz", "errors": e.errors}
        )
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as exc:
        db.rollback()
        logger.exception("Strateji oluşturulamadı")
        raise HTTPException(
            status_code=500,
            detail="Strateji oluşturulamadı. Lütfen tekrar deneyin.",
        ) from exc
    return {"message": "Strateji oluşturuldu", "strategy": strategy}


@router.put("/{strategy_id}")
def update_strategy(
    strategy_id: str,
    request: StrategyUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Mevcut stratejiyi günceller (yalnızca sahibi)."""
    try:
        result = _repo.update_strategy(db, strategy_id, request, current_user.id)
    except StrategyValidationError as e:
        db.rollback()
        raise HTTPException(
            status_code=422, detail={"message": "Strateji geçersiz", "errors": e.errors}
        )
    if result is None:
        raise HTTPException(status_code=404, detail=f"Strateji bulunamadı: {strategy_id}")
    return {"message": "Strateji güncellendi", "strategy": result}


@router.delete("/{strategy_id}")
def delete_strategy(
    strategy_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Stratejiyi siler (yalnızca sahibi). Tarama geçmişi de birlikte silinir."""
    success = _repo.delete_strategy(db, strategy_id, current_user.id)
    if not success:
        raise HTTPException(status_code=404, detail=f"Strateji bulunamadı: {strategy_id}")
    return {"message": "Strateji silindi", "strategy_id": strategy_id}


def load_evaluation_data(
    request: EvaluateRequest, strategy: dict
) -> tuple[pd.DataFrame, dict[str, pd.DataFrame], List[Dict[str, Any]]]:
    """Testin ana serisi, üst zaman dilimleri ve kapsama uyarıları.

    Tekli test ile optimizasyon aynı yoldan yükler: ikisi aynı istekte farklı
    mumlar görseydi sonuçları kıyaslanamazdı. Hatalar HTTP hatasına çevrilir.
    """
    # Tarih aralığını hazırla
    if request.end:
        try:
            end_dt = datetime.strptime(request.end, "%Y-%m-%d")
        except ValueError:
            raise AppHTTPException(
                400, "Geçersiz bitiş tarihi formatı (YYYY-MM-DD)",
                code="invalid_date", source="strategy", retryable=False,
            )
    else:
        end_dt = utc_now()

    limit_bars = request.limit_bars if request.limit_bars is not None else 1000
    if limit_bars > MAX_LIMIT_BARS:
        limit_bars = MAX_LIMIT_BARS

    if request.start:
        try:
            start_dt = datetime.strptime(request.start, "%Y-%m-%d")
        except ValueError:
            raise AppHTTPException(
                400, "Geçersiz başlangıç tarihi formatı (YYYY-MM-DD)",
                code="invalid_date", source="strategy", retryable=False,
            )
    elif limit_bars == 0:
        # "Tüm Veri (Sınırsız)" seçildiğinde geniş sabit pencere kullanılır;
        # mum sayısına göre ölçekleme burada anlamsız olur.
        if request.timeframe in ("1m", "5m", "15m"):
            start_dt = end_dt - timedelta(days=90)
        elif request.timeframe in ("1h", "4h"):
            start_dt = end_dt - timedelta(days=365 * 3)
        else:
            start_dt = datetime(2010, 1, 1)
    else:
        start_dt = lookback_start_for_bars(end_dt, request.timeframe, limit_bars)

    # Ana zaman dilimi verisini yükle
    try:
        df = _loader.load_data(
            provider_name=request.provider,
            symbol=request.symbol,
            timeframe=request.timeframe,
            start_time=start_dt,
            end_time=end_dt,
        )
    except SymbolNotFoundError as exc:
        raise symbol_not_found_error(exc) from exc
    except ValueError as exc:
        raise AppHTTPException(
            400, str(exc), code="invalid_request", source="strategy", retryable=False,
        )
    except Exception as exc:
        logger.exception("Strateji değerlendirme verisi yüklenemedi")
        raise AppHTTPException(
            502,
            "Piyasa verisi yüklenemedi. Lütfen biraz sonra tekrar deneyin.",
            code="provider_unavailable",
            source="data",
            retryable=True,
        ) from exc

    if df.empty:
        # Hata değil BOŞ sonuç: arayüz bunu kırmızı kutu yerine "bu aralıkta
        # veri yok, aralığı değiştir" boş durumu olarak gösterir.
        raise AppHTTPException(
            404, "Belirtilen aralıkta veri bulunamadı",
            code="data_range_empty", source="data", retryable=False,
        )

    # Çoklu timeframe verilerini yükle (varsa) — tekli test ve toplu tarama
    # arasında tutarlılık için ortak yardımcı kullanılır.
    #
    # Yükleme başarısız olursa test SÜRDÜRÜLMEZ: eksik bir üst dilim filtresi
    # sessizce ana zaman dilimine düşerdi ve kullanıcı istediğinden farklı bir
    # stratejinin sonucunu doğru sanardı.
    try:
        multi_tf_data = _engine.load_multi_tf_data(
            strategy=strategy,
            provider=request.provider,
            symbol=request.symbol,
            loader=_loader,
            start_dt=start_dt,
            end_dt=end_dt,
            param_overrides=request.param_overrides,
        )
    except MultiTimeframeDataError as e:
        raise AppHTTPException(
            502, str(e), code="multi_tf_unavailable", source="data", retryable=True,
        )

    # Kapsama uyarısı KIRPMADAN ÖNCE hesaplanır: başlangıç tarihi verilmiş
    # ve son N mum alınmışsa ilk mum doğal olarak geç başlar — bu sağlayıcının
    # geçmişinin kısa olduğunu göstermez (gerçek veriyle yakalandı: WIFUSDT,
    # başlangıç 2020, 1000 mum → "veri 2024-03-23'te başlıyor" deniyordu,
    # oysa listeleme 2024-03-05).
    warnings = _coverage_warnings(df, request, limit_bars, start_dt)

    if limit_bars > 0 and len(df) > limit_bars:
        df = df.tail(limit_bars).reset_index(drop=True)
    return df, multi_tf_data, warnings


@router.post("/{strategy_id}/evaluate")
def evaluate_strategy(
    request: EvaluateRequest,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Stratejiyi verilen sembol/timeframe üzerinde çalıştırır (yalnızca sahibi).

    Sinyalleri döndürür (BUY/SELL noktaları).
    """
    _evaluate_rate_limiter.check(current_user.id)

    df, multi_tf_data, warnings = load_evaluation_data(request, strategy)

    # Aynı test aynı veriyle daha önce koşulduysa kayıtlı sonucu kullan
    # (bkz. engines/evaluation_cache.py). İz, veri YÜKLENDİKTEN sonra alınır:
    # oluşmakta olan mum ya da sağlayıcı düzeltmesi veriyi değiştirdiyse iz de
    # değişir ve sonuç yeniden hesaplanır. Bu adımın hatası testi bozmamalı.
    request_payload = request.model_dump()
    fingerprint: Optional[str] = None
    cached_result: Optional[dict] = None
    try:
        fingerprint = compute_evaluation_fingerprint(strategy, request_payload, df, multi_tf_data)
        cached_result = _repo.find_reusable_evaluation(
            db,
            user_id=current_user.id,
            strategy_id=strategy["id"],
            provider=request.provider,
            symbol=request.symbol,
            timeframe=request.timeframe,
            fingerprint=fingerprint,
        )
    except Exception:
        logger.warning("Test sonucu önbelleği okunamadı", exc_info=True)
        cached_result = None

    if cached_result is not None:
        return _evaluate_response(cached_result, request, from_cache=True, db=db,
                                  user_id=current_user.id, strategy=strategy,
                                  request_payload=request_payload, fingerprint=fingerprint,
                              warnings=warnings)

    # Değerlendir
    try:
        result = _engine.evaluate(
            strategy=strategy,
            df=df,
            param_overrides=request.param_overrides,
            multi_tf_data=multi_tf_data if multi_tf_data else None,
            allow_short=request.allow_short,
            starting_balance=request.starting_balance,
            sizing=PositionSizing.from_dict(request.sizing),
        )
    except ValueError as e:
        # Geçersiz parametre override'ı gibi istemci hataları (bkz.
        # RuleEngine._resolve_params) sunucu hatası değildir.
        raise AppHTTPException(
            400, str(e), code="invalid_parameters", source="strategy", retryable=False,
        )
    except Exception as exc:
        logger.exception("Strateji değerlendirmesi başarısız")
        raise AppHTTPException(
            500,
            "Strateji değerlendirilemedi. Lütfen tekrar deneyin.",
            code="evaluation_failed",
            source="server",
            retryable=True,
        ) from exc

    return _evaluate_response(result, request, from_cache=False, db=db,
                              user_id=current_user.id, strategy=strategy,
                              request_payload=request_payload, fingerprint=fingerprint,
                              warnings=warnings)


# Gün cinsinden bir mumun yaklaşık uzunluğu (kapsama uyarısının toleransı için).
_BAR_DAYS = {"1m": 1 / 1440, "5m": 5 / 1440, "15m": 15 / 1440, "1h": 1 / 24, "4h": 4 / 24, "1d": 1, "1w": 7}


def _tr_int(value: int) -> str:
    """Türkçe binlik ayırıcı: 10000 → "10.000" (Python'un `:,` biçimi "10,000" verir)."""
    return f"{value:,}".replace(",", ".")


def _coverage_warnings(df, request: EvaluateRequest, limit_bars: int, start_dt: datetime) -> List[Dict[str, Any]]:
    """
    Test tamamlandı ama istenenden AZ veriyle: hata değil, uyarı.

    Sağlayıcının geçmişi kısa olabilir (yeni listelenmiş sembol) ya da
    zaman dilimi saklama sınırı (RETENTION_*) geriye gidişi kısıtlıyor
    olabilir. Kullanıcı 10.000 mum isteyip 2.000 mumla test edildiğini
    bilmezse sonucu olduğundan güvenilir sanır.
    """
    warnings: List[Dict[str, Any]] = []
    if df.empty:
        return warnings

    if not request.start and limit_bars > 0 and len(df) < limit_bars:
        warnings.append({
            "code": "fewer_bars",
            "message": (
                f"İstenen {_tr_int(limit_bars)} mumun yalnızca {_tr_int(len(df))} tanesi bulundu "
                "(sağlayıcının geçmişi ya da saklama sınırı)."
            ),
            "requested": limit_bars,
            "actual": int(len(df)),
        })
    elif request.start:
        first = pd.Timestamp(df["timestamp"].iloc[0])
        if first.tzinfo is not None:
            first = first.tz_convert(None)
        # Hafta sonu/tatil boşlukları uyarı sayılmasın: en az 4 gün ya da
        # 3 mum kadar sonra başlıyorsa uyar.
        tolerance = timedelta(days=max(4.0, 3 * _BAR_DAYS.get(request.timeframe, 1)))
        if first - pd.Timestamp(start_dt) > tolerance:
            warnings.append({
                "code": "history_starts_later",
                "message": (
                    f"Veri {first:%Y-%m-%d} tarihinde başlıyor; istenen başlangıç "
                    f"{start_dt:%Y-%m-%d}. Test daha kısa bir dönemi kapsıyor."
                ),
                "requested": f"{start_dt:%Y-%m-%d}",
                "actual": f"{first:%Y-%m-%d}",
            })
    return warnings


def _evaluate_response(
    result: dict,
    request: EvaluateRequest,
    *,
    from_cache: bool,
    db: Session,
    user_id: str,
    strategy: dict,
    request_payload: dict,
    fingerprint: Optional[str],
    warnings: Optional[List[Dict[str, Any]]] = None,
) -> EvaluateResponse:
    """
    Sonucu geçmişe yazar ve yanıta çevirir.

    Önbellekten dönen sonuç da yeniden yazılır: geçmiş listesinde en üste
    çıkar ("az önce çalıştırdım") — yeni hesaplanmış bir testten farkı yok.
    """
    # Sonucu tekli test geçmişine kaydet (toplu tarama da aynı şekilde davranır).
    # Geçmiş kaydı başarısız olsa bile değerlendirme sonucu döndürülmeli.
    #
    # Uyarılar da kayda yazılır: geçmişten (ya da sayfa yenilendikten sonra)
    # açılan sonuç "istenenden az mum" gibi kısıtı göstermezse, kullanıcı
    # onu tam veriyle yapılmış bir test sanar.
    try:
        _repo.save_evaluation(
            db=db,
            user_id=user_id,
            strategy_id=strategy["id"],
            strategy_name=strategy.get("name", ""),
            request=request_payload,
            result={**result, "warnings": warnings or []},
            fingerprint=fingerprint,
        )
    except Exception as e:
        db.rollback()
        logger.warning("Test gecmisi kaydedilemedi: %s", e, exc_info=True)

    return EvaluateResponse(
        strategy_id=result["strategy_id"],
        strategy_name=result["strategy_name"],
        symbol=request.symbol,
        provider=request.provider,
        timeframe=request.timeframe,
        total_bars=result["total_bars"],
        signals=[
            SignalResult(
                timestamp=s["timestamp"],
                signal=s["signal"],
                price=s.get("price", 0.0),
                conditions_met=s["conditions_met"],
                entry_price=s.get("entry_price"),
                pnl_percent=s.get("pnl_percent"),
                signal_timestamp=s.get("signal_timestamp"),
            )
            for s in result["signals"]
        ],
        buy_count=result["buy_count"],
        sell_count=result["sell_count"],
        total_trades=result.get("total_trades", 0),
        winning_trades=result.get("winning_trades", 0),
        losing_trades=result.get("losing_trades", 0),
        win_rate=result.get("win_rate", 0.0),
        total_pnl_percent=result.get("total_pnl_percent", 0.0),
        performance=result.get("performance"),
        buy_and_hold=result.get("buy_and_hold"),
        outperformance_pct=result.get("outperformance_pct"),
        open_position=result.get("open_position"),
        from_cache=from_cache,
        warnings=warnings or [],
    )


def _run_batch_scan_job(
    scan_id: str,
    strategy: dict,
    symbols: List[str],
    provider: str,
    timeframe: str,
    start_dt: datetime,
    end_dt: datetime,
    limit_bars: int,
    param_overrides: Optional[Dict[str, Any]],
    allow_short: Optional[bool],
    starting_balance: float,
    sizing: Optional[Dict[str, Any]],
    max_concurrent_positions: int,
) -> None:
    """Toplu taramayı arka planda (BackgroundTasks) çalıştırır.

    HTTP isteği çoktan yanıtlanmış olduğu için burada request'e bağlı `db`
    session'ı kullanılamaz (kapatılmış olur); kendi session'ını açar. Her
    sembol bittikçe sonucu veritabanına yazar, böylece frontend `/status`
    endpoint'inden ilerlemeyi kademeli olarak okuyabilir.

    `requests`'e verilen `timeout` DNS çözümlemesini kapsamaz: sağlayıcı
    (özellikle Yahoo Finance/BIST-Nasdaq) DNS veya bağlantı seviyesinde
    donarsa, ilgili thread süresiz asılı kalabilir ve `as_completed` de onu
    süresiz bekler — tarama sonsuza dek "running" görünür (scanned_count
    hiç ilerlemez). Bu yüzden burada `concurrent.futures.wait` ile bir tur
    içinde HİÇBİR görev bitmezse elde kalanları zaman aşımı hatası olarak
    işaretleyip taramayı yine de sonlandırıyoruz.
    """
    from concurrent.futures import ThreadPoolExecutor, wait

    ROUND_TIMEOUT_SECONDS = 30

    db = SessionLocal()
    results: list[dict] = []
    last_write: Optional[float] = None

    def record(result: dict) -> None:
        """Sonucu listeye ekler; kayda en çok SCAN_WRITE_INTERVAL_SECONDS'ta bir yazar.

        İlk sembol hemen yazılır (kullanıcı taramanın yürüdüğünü görsün).
        Yavaş taramada her sembol yine anında düşer; önbellekten saniyede
        onlarca sembol geçen taramada ara yazımlar birleşir.
        """
        nonlocal last_write
        results.append(result)
        now = time.monotonic()
        if last_write is None or now - last_write >= SCAN_WRITE_INTERVAL_SECONDS:
            _scanner.write_scan_progress(db, scan_id=scan_id, results=results)
            last_write = now

    if not _provider_job_slots.acquire(blocking=False):
        _scanner.fail_scan(
            db,
            scan_id=scan_id,
            error="Veri sağlayıcı işleri dolu. Lütfen biraz sonra tekrar deneyin.",
        )
        db.close()
        return

    release_provider_slot = True
    # Sıralı (tek işçi): sağlayıcılar (özellikle Yahoo Finance) çok sayıda eşzamanlı
    # isteği kısıtlayıp yavaşlatabiliyor/donmaya sebep olabiliyor; tek tek taramak
    # toplamda daha güvenilir ve sonuçlar zaten bitiği anda aşağıya düşüyor.
    executor = ThreadPoolExecutor(max_workers=1)
    try:
        for index, sym in enumerate(symbols):
            if _scanner.is_cancelled(db, scan_id):
                break
            future = executor.submit(
                _engine.evaluate_symbol,
                strategy=strategy,
                symbol=sym,
                provider=provider,
                timeframe=timeframe,
                loader=_loader,
                start_dt=start_dt,
                end_dt=end_dt,
                limit_bars=limit_bars,
                param_overrides=param_overrides,
                allow_short=allow_short,
                starting_balance=starting_balance,
                sizing=PositionSizing.from_dict(sizing),
            )
            done, _ = wait({future}, timeout=ROUND_TIMEOUT_SECONDS)
            if not done:
                # Çalışan thread iptal edilemez. Slot, future gerçekten dönene
                # kadar callback tarafından tutulur; sıradaki semboller hiç
                # submit edilmez, böylece yüzlerce bekleyen Future oluşmaz.
                release_provider_slot = False
                future.add_done_callback(lambda _future: _provider_job_slots.release())
                remaining = symbols[index:]
                for remaining_symbol in remaining:
                    record({
                        "symbol": remaining_symbol,
                        "error": "Zaman aşımı: veri sağlayıcıdan yanıt alınamadı",
                    })
                break

            try:
                result = future.result()
            except Exception:
                logger.exception("Toplu taramada sembol değerlendirilemedi: %s", sym)
                result = {"symbol": sym, "error": "Sembol değerlendirilemedi"}
            record(result)

        # Aralığa takılıp yazılmamış son sonuçlar.
        _scanner.write_scan_progress(db, scan_id=scan_id, results=results)

        # Sermaye paylastirmali portfoy sonucu. Tekli sonuclarin toplami
        # DEGILDIR: o pozisyonlar ayni parayi paylasir ve bir kismina hic
        # girilemez (bkz. portfolio_from_batch).
        portfolio = None
        try:
            portfolio = portfolio_from_batch(
                results,
                starting_balance=starting_balance,
                sizing=PositionSizing.from_dict(sizing),
                max_concurrent_positions=max_concurrent_positions,
            )
        except Exception as e:
            # Portfoy ozeti "olsa iyi olur": hesabi patlarsa taramanin kendisi
            # yine de tamamlanmis sayilmali.
            logger.warning("Portfoy simulasyonu basarisiz (%s): %s", scan_id, e, exc_info=True)

        _scanner.finish_scan(db, scan_id=scan_id, portfolio=portfolio)
    except Exception:
        logger.exception("Toplu tarama tamamlanamadı: %s", scan_id)
        _scanner.fail_scan(
            db,
            scan_id=scan_id,
            error="Tarama tamamlanamadı. Lütfen tekrar deneyin.",
        )
    finally:
        db.close()
        # Hâlâ asılı duran (donmuş) thread'leri beklemeden çık; response zaten
        # gönderildi ve tarama kaydı yukarıda sonuçlandırıldı.
        executor.shutdown(wait=False, cancel_futures=True)
        if release_provider_slot:
            _provider_job_slots.release()


@router.post("/{strategy_id}/batch-evaluate")
def batch_evaluate_strategy(
    request: BatchEvaluateRequest,
    background_tasks: BackgroundTasks,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Stratejiyi birden fazla sembol üzerinde arka planda değerlendirir (yalnızca sahibi).

    İstek anında bir `scan_id` ile döner; gerçek tarama arka planda devam eder.
    İlerleme `/scans/{scan_id}/status` ile sorgulanır. Bu sayede tek bir HTTP
    isteği hiçbir zaman uzun sürmez ve Vercel'in harici proxy zaman aşımına
    (ROUTER_EXTERNAL_TARGET_ERROR) takılmaz.
    """
    _batch_rate_limiter.check(current_user.id)

    if request.end:
        try:
            end_dt = datetime.strptime(request.end, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(status_code=400, detail="Geçersiz bitiş tarihi formatı (YYYY-MM-DD)")
    else:
        end_dt = utc_now()

    limit_bars = request.limit_bars if request.limit_bars is not None else 1000
    if limit_bars > MAX_LIMIT_BARS:
        limit_bars = MAX_LIMIT_BARS

    if request.start:
        try:
            start_dt = datetime.strptime(request.start, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(status_code=400, detail="Geçersiz başlangıç tarihi formatı (YYYY-MM-DD)")
    elif limit_bars <= 0:
        # Toplu taramada "sınırsız" seçeneği yok, ama savunma amaçlı sabit
        # pencereye düş (mum sayısına göre ölçekleme burada anlamsız olur).
        if request.timeframe in ("1m", "5m", "15m"):
            start_dt = end_dt - timedelta(days=182)  # ~6 ay
        elif request.timeframe in ("1h", "4h"):
            start_dt = end_dt - timedelta(days=3 * 365)
        else:
            start_dt = end_dt - timedelta(days=10 * 365)
    else:
        start_dt = lookback_start_for_bars(end_dt, request.timeframe, limit_bars)

    scan = _scanner.create_running_scan(
        db=db,
        strategy_id=strategy["id"],
        strategy_name=strategy.get("name", "Strateji"),
        provider=request.provider,
        timeframe=request.timeframe,
        total_symbols=len(request.symbols),
        user_id=current_user.id,
    )

    background_tasks.add_task(
        _run_batch_scan_job,
        scan_id=scan["scan_id"],
        strategy=strategy,
        symbols=request.symbols,
        provider=request.provider,
        timeframe=request.timeframe,
        start_dt=start_dt,
        end_dt=end_dt,
        limit_bars=limit_bars,
        param_overrides=request.param_overrides,
        allow_short=request.allow_short,
        starting_balance=request.starting_balance,
        sizing=request.sizing,
        max_concurrent_positions=request.max_concurrent_positions,
    )

    return scan


@router.get("/{strategy_id}/scans")
def get_strategy_scans(
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Bir stratejiye ait tarama geçmişini döndürür (yalnızca sahibi)."""
    scans = _scanner.get_scans(db, strategy["id"], current_user.id)
    latest = scans[0] if scans else None
    return {"strategy_id": strategy["id"], "scans": scans, "latest": latest}


@router.post("/{strategy_id}/scans")
def save_strategy_scan(
    request: SaveScanRequest,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Strateji tarama sonucunu manuel olarak kaydeder (yalnızca sahibi)."""
    scan_item = _scanner.save_scan(
        db=db,
        strategy_id=strategy["id"],
        strategy_name=strategy.get("name", "Strateji"),
        provider=request.provider,
        timeframe=request.timeframe,
        results=request.results,
        user_id=current_user.id,
    )
    return {"message": "Tarama kaydedildi", "scan": scan_item}


@router.post("/{strategy_id}/scans/{scan_id}/cancel")
def cancel_scan(
    scan_id: str,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Arka planda çalışan taramayı durdurur (yalnızca sahibi; idempotent).

    Taranmış sembollerin sonuçları ve onların portföy özeti korunur; durum
    ``cancelled`` olur. Bitmiş bir tarama için çağrı bir şey değiştirmez ve
    güncel kaydı döndürür.
    """
    scan = _scanner.cancel_scan(db, strategy["id"], scan_id, current_user.id)
    if not scan:
        raise HTTPException(status_code=404, detail="Tarama bulunamadı")
    return scan


@router.get("/{strategy_id}/scans/{scan_id}/status")
def get_scan_status(
    scan_id: str,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Arka planda çalışan (veya biten) bir taramanın güncel durumunu döndürür (yalnızca sahibi).

    Frontend, `/batch-evaluate` çağrısından dönen `scan_id` ile bunu birkaç
    saniyede bir sorgulayarak ilerlemeyi (status/scanned_count/results) takip eder.
    """
    scan = _scanner.get_scan(db, strategy["id"], scan_id, current_user.id)
    if not scan:
        raise HTTPException(status_code=404, detail="Tarama bulunamadı")
    return scan

