"""
Açılışta favori sembollerin piyasa verisini önceden ısıtma.

Üretimde (Render free) servis boşta uyuyor ve disk kalıcı değil: her uyanışta
`DataLoader`'ın RAM önbelleği de parquet dosyaları da boş. Uyandıran ilk
kullanıcı her sembolün tüm geçmişini sağlayıcıdan bekliyordu.

Bu modül, açılıştan kısa bir süre sonra arkaplanda, kullanıcıların
"Favoriler" listelerinde en çok geçen sembolleri grafiğin VARSAYILAN geçmiş
penceresiyle yükler. Böylece bir kullanıcı favorisini açtığında veri RAM'de
hazırdır ve yalnızca (varsa) son birkaç mum sağlayıcıdan istenir.

Tasarım kararları:
  - Pencere, `/market/data`'nın başlangıç verilmediğinde kullandığı pencerenin
    AYNISIDIR (`default_history_start`). Daha dar ısıtmak, ilk gerçek isteğin
    yine sağlayıcıya gitmesi demek olurdu.
  - Sıralı ve aralıklı: uyanan sunucuda ilk kullanıcının kendi istekleriyle
    sağlayıcı kotası için yarışmamak için tek tek, aralarında beklenerek.
  - Bir sembolün hatası turu durdurmaz; durdurma olayı (kapanış) durdurur.
  - Testlerde ve `WARMUP_ON_STARTUP=false` iken hiç çalışmaz.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Callable, Iterable, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

FAVORITES_LIST_ID = "favoriler"


def default_history_start(timeframe: str, end_dt: datetime) -> datetime:
    """
    `/market/data` başlangıç verilmeden çağrıldığında kullanılan pencere.

    Grafik ilk açılışta önce hızlı pencereyi, ardından arkaplanda başlangıçsız
    (= bu pencere) isteği atıyor; ısıtma da aynı aralığı yüklemeli.
    """
    if timeframe == "1mo":
        return end_dt - timedelta(days=20 * 365)
    if timeframe in ("1w", "1d"):
        return end_dt - timedelta(days=10 * 365)
    if timeframe in ("4h", "1h"):
        return end_dt - timedelta(days=3 * 365)
    # 15m, 5m, 1m
    return end_dt - timedelta(days=182)


def _iter_favorite_items(lists: Any) -> Iterable[Tuple[str, str]]:
    """Bir kullanıcının `watchlists.lists` JSON'undan (provider, SYMBOL) çiftleri."""
    if not isinstance(lists, list):
        return
    for group in lists:
        if not isinstance(group, dict) or group.get("id") != FAVORITES_LIST_ID:
            continue
        items = group.get("items")
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict) or item.get("kind") == "section":
                continue
            provider = str(item.get("provider") or "").strip().lower()
            symbol = str(item.get("symbol") or "").strip().upper()
            if provider and symbol:
                yield provider, symbol


def rank_favorite_symbols(
    all_lists: Iterable[Any],
    supported_providers: Iterable[str],
    limit: int,
) -> List[Tuple[str, str]]:
    """
    Tüm kullanıcıların favorilerini popülerliğe göre sıralar (saf).

    Bir kullanıcı aynı sembolü iki kez eklemişse bir kez sayılır. Eşit
    popülerlikte ilk görülme sırası korunur, böylece sonuç belirlenimci olur.
    Desteklenmeyen sağlayıcılar atlanır.
    """
    supported = {p.lower() for p in supported_providers}
    counts: Counter = Counter()
    first_seen: dict = {}
    for lists in all_lists:
        per_user: list = []
        for pair in _iter_favorite_items(lists):
            if pair not in per_user:
                per_user.append(pair)
        for pair in per_user:
            counts[pair] += 1
            first_seen.setdefault(pair, len(first_seen))
    ranked = sorted(counts, key=lambda pair: (-counts[pair], first_seen[pair]))
    return [pair for pair in ranked if pair[0] in supported][: max(0, limit)]


def collect_favorite_symbols(db, supported_providers: Iterable[str], limit: int) -> List[Tuple[str, str]]:
    """Veritabanındaki tüm izleme listelerinden en popüler favoriler."""
    from app.database.models import Watchlist

    rows = db.query(Watchlist.lists).all()
    return rank_favorite_symbols([r[0] for r in rows], supported_providers, limit)


@dataclass
class WarmupReport:
    warmed: List[str] = field(default_factory=list)
    failed: List[str] = field(default_factory=list)
    stopped: bool = False


def warm_market_cache(
    targets: Sequence[Tuple[str, str]],
    timeframes: Sequence[str],
    load: Callable[..., Any],
    *,
    now: Callable[[], datetime],
    stop_event: Optional[threading.Event] = None,
    gap_seconds: float = 0.5,
    sleep: Callable[[float], Any] = time.sleep,
) -> WarmupReport:
    """
    Hedefleri sırayla yükler. `load`, `DataLoader.load_data` imzasındadır.

    Önce TÜM semboller için ilk zaman dilimi, sonra ikinci dilim... sırası
    izlenir: en olası istek (varsayılan grafik dilimi) her sembolde önce hazır
    olur. Hiçbir koşulda hata fırlatmaz.
    """
    report = WarmupReport()
    first = True
    for timeframe in timeframes:
        for provider, symbol in targets:
            if stop_event is not None and stop_event.is_set():
                report.stopped = True
                return report
            if not first and gap_seconds > 0:
                # Durdurma olayı varsa bekleme de kesilebilir olsun.
                if stop_event is not None:
                    if stop_event.wait(gap_seconds):
                        report.stopped = True
                        return report
                else:
                    sleep(gap_seconds)
            first = False

            label = f"{provider}:{symbol}:{timeframe}"
            end_dt = now()
            try:
                load(
                    provider_name=provider,
                    symbol=symbol,
                    timeframe=timeframe,
                    start_time=default_history_start(timeframe, end_dt),
                    end_time=end_dt,
                )
                report.warmed.append(label)
            except Exception:
                logger.warning("Isıtma başarısız: %s", label, exc_info=True)
                report.failed.append(label)
    return report


def start_warmup_thread(
    *,
    delay_seconds: float,
    timeframes: Sequence[str],
    max_symbols: int,
    gap_seconds: float,
    stop_event: threading.Event,
) -> threading.Thread:
    """
    Isıtmayı arkaplan thread'inde başlatır (lifespan'den çağrılır).

    Açılışı bloklamaz; gecikme, uyanan sunucunun ilk isteğine öncelik verir.
    """

    def run() -> None:
        if stop_event.wait(delay_seconds):
            return
        try:
            from app.data.loader import loader
            from app.database.postgres import SessionLocal
            from app.utils.time import utc_now

            db = SessionLocal()
            try:
                targets = collect_favorite_symbols(db, loader.providers.keys(), max_symbols)
            finally:
                db.close()
            if not targets:
                logger.info("Isıtma: favori sembol yok, atlandı")
                return
            started = time.monotonic()
            report = warm_market_cache(
                targets,
                timeframes,
                loader.load_data,
                now=utc_now,
                stop_event=stop_event,
                gap_seconds=gap_seconds,
            )
            logger.info(
                "Isıtma bitti: %d yüklendi, %d başarısız, %.1f sn%s",
                len(report.warmed),
                len(report.failed),
                time.monotonic() - started,
                " (durduruldu)" if report.stopped else "",
            )
        except Exception:
            logger.warning("Isıtma çalışamadı", exc_info=True)

    thread = threading.Thread(target=run, name="market-warmup", daemon=True)
    thread.start()
    return thread
