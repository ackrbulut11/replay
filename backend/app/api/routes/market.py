"""
Piyasa verisi REST API uçları.

**Tüm uçlar giriş gerektirir ve kullanıcı başına hız sınırlıdır.** Eskiden
tamamı herkese açıktı: `/data` tek bir istekle onlarca sayfalık Yahoo/Binance
indirmesi tetikleyebildiği için dağıtılmış backend, herkesin kullanabileceği
sınırsız bir piyasa verisi proxy'sine dönüşüyordu — sağlayıcıların sunucu
IP'sini engellemesi ve barındırma kotasının tükenmesi an meselesiydi.
Frontend'deki `isAuthenticated` kontrolleri yalnızca istemci tarafı süslemeydi.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import logging
import threading
import time
from typing import Optional, List, Dict

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from app.auth.dependencies import MarketPrincipal, get_market_principal
from app.core.config import settings
from app.core.errors import symbol_not_found_error
from app.data.providers.base import SymbolNotFoundError
from app.core.perf import carry_request_context, note_rows
from app.core.security import RateLimiter, client_ip
from app.data.loader import (
    loader as shared_loader,
    SOURCE_TIMEFRAME_COLUMN,
    WINDOW_BARS_AFTER,
    WINDOW_BARS_BEFORE,
)
from app.data.symbols import get_symbols, search_symbols
from app.data.warmup import default_history_start
from app.utils.time import utc_now

logger = logging.getLogger(__name__)

# Kullanıcı başına dakikalık istek sınırı. Gerçek kullanımın belirgin şekilde
# üstünde: izleme listesi 15 sn'de bir tek `/quotes` isteği atıyor, grafik
# gezinmesi sembol başına birkaç istek üretiyor. Amaç insan kullanımını
# engellemek değil, tek bir hesabın sağlayıcı kotasını tüketmesini önlemek.
_rate_limiter = RateLimiter(
    max_requests=settings.MARKET_RATE_LIMIT_PER_MINUTE,
    window_seconds=60,
    detail="Piyasa verisi istek sınırına ulaşıldı. Lütfen biraz sonra tekrar deneyin.",
)


_guest_rate_limiter = RateLimiter(
    max_requests=settings.GUEST_RATE_LIMIT_PER_MINUTE,
    window_seconds=60,
    detail="Misafir istek sınırına ulaşıldı. Sınırsız kullanım için giriş yapın.",
)

# Misafirin görebildiği zaman dilimleri. Dakikalık veriler sağlayıcı kotasının
# ve parquet önbelleğinin asıl tüketicisi; misafire kapalıdır.
GUEST_TIMEFRAMES = frozenset({"1h", "4h", "1d"})


def rate_limited_principal(
    request: Request,
    principal: MarketPrincipal = Depends(get_market_principal),
) -> MarketPrincipal:
    """Kullanıcıyı ya da misafiri döndürür ve istek sayacını işletir.

    Misafir kimliği serbestçe yeniden alınabildiği için misafirin sayacı token'a
    değil IP'ye bağlıdır; yoksa her yeni token sınırı sıfırlardı.
    """
    if principal.is_guest:
        _guest_rate_limiter.check(f"guest:{client_ip(request)}")
    else:
        _rate_limiter.check(principal.id)
    return principal


def _guest_forbidden(detail: str) -> HTTPException:
    return HTTPException(status_code=403, detail=detail)


def _require_guest_timeframe(principal: MarketPrincipal, timeframe: str) -> None:
    if principal.is_guest and timeframe not in GUEST_TIMEFRAMES:
        raise _guest_forbidden(
            "Misafir modunda yalnızca 1 saat, 4 saat ve 1 gün verileri açık. "
            "Diğer zaman dilimleri için giriş yapın."
        )


router = APIRouter(
    prefix="/market",
    tags=["market"],
    dependencies=[Depends(rate_limited_principal)],
)
# Paylasilan tek ornek (bkz. data/loader.py sonundaki not).
loader = shared_loader
MAX_QUOTES_PER_REQUEST = 200

# Fiyat tablosunda yüklenemeyen semboller bu kadar süre yeniden denenmez.
#
# İzleme listesi 15 sn'de bir `/quotes` atıyor. Yüklenemeyen bir sembol
# (sağlayıcı hatası, kota, desteklenmeyen sembol) her seferinde yeniden
# sağlayıcıya gidiyor ve bütün isteği ~1,5 sn bekletiyordu; sonuç yine boş
# satırdı. Kayıt yalnızca bu uçta ve kısa süreli tutulur: loader'ın
# "başarısız çağrı önbelleğe yazılmaz" kuralı değişmez, grafik ve testler
# sembolü her zaman yeniden dener.
QUOTE_FAILURE_TTL_SECONDS = 60.0
_quote_failures: Dict[tuple, float] = {}
_quote_failures_lock = threading.Lock()


def _quote_recently_failed(key: tuple, now: float) -> bool:
    with _quote_failures_lock:
        failed_at = _quote_failures.get(key)
        if failed_at is None:
            return False
        if now - failed_at >= QUOTE_FAILURE_TTL_SECONDS:
            del _quote_failures[key]
            return False
        return True


def _remember_quote_failure(key: tuple, now: float) -> None:
    with _quote_failures_lock:
        _quote_failures[key] = now

@router.get("/symbols")
def list_symbols(
    provider: Optional[str] = Query(None, description="Optional provider filter (binance, nasdaq, bist)")
) -> List[Dict[str, str]]:
    """Returns catalog of stocks/symbols with names and sectors."""
    return get_symbols(provider)

@router.get("/search")
def search_market_symbols(
    q: str = Query("", description="Search query string"),
    provider: Optional[str] = Query(None, description="Optional provider filter (binance, nasdaq, bist)")
) -> List[Dict[str, str]]:
    """Search for symbols across BIST, NASDAQ, and Binance."""
    return search_symbols(q, provider)


@router.get("/quotes")
def get_market_quotes(
    items: str = Query(
        ...,
        min_length=1,
        max_length=10000,
        description="Comma-separated provider:symbol pairs, e.g. bist:THYAO,nasdaq:AAPL,binance:BTCUSDT",
    ),
    principal: MarketPrincipal = Depends(rate_limited_principal),
) -> List[Dict]:
    """Returns latest price and daily change percentage for a list of symbols concurrently."""
    from datetime import timedelta
    end_dt = utc_now()
    start_dt = end_dt - timedelta(days=14)

    item_pairs = [i.strip() for i in items.split(",") if i.strip()]
    if len(item_pairs) > MAX_QUOTES_PER_REQUEST:
        raise HTTPException(
            status_code=400,
            detail=f"Tek istekte en fazla {MAX_QUOTES_PER_REQUEST} sembol sorgulanabilir.",
        )
    if principal.is_guest and len(item_pairs) > settings.GUEST_MAX_QUOTE_SYMBOLS:
        raise _guest_forbidden(
            f"Misafir modunda izleme listesi en fazla {settings.GUEST_MAX_QUOTE_SYMBOLS} sembol olabilir."
        )

    def fetch_single_quote(item: str) -> Dict:
        parts = item.split(":")
        if len(parts) != 2:
            return {"provider": "", "symbol": item, "lastPrice": None, "change": None, "changePercent": None}
        provider, symbol = parts[0].lower(), parts[1].upper()
        failure_key = (provider, symbol)
        if _quote_recently_failed(failure_key, time.monotonic()):
            return {"provider": provider, "symbol": symbol, "lastPrice": None, "change": None, "changePercent": None}
        try:
            df = loader.load_data(
                provider_name=provider,
                symbol=symbol,
                timeframe="1d",
                start_time=start_dt,
                end_time=end_dt
            )
            if df.empty or len(df) == 0:
                return {
                    "provider": provider,
                    "symbol": symbol,
                    "lastPrice": None,
                    "change": None,
                    "changePercent": None
                }

            if len(df) >= 2:
                last_close = float(df.iloc[-1]["close"])
                prev_close = float(df.iloc[-2]["close"])
            else:
                last_close = float(df.iloc[-1]["close"])
                prev_close = float(df.iloc[-1]["open"])

            change = last_close - prev_close
            change_percent = (change / prev_close * 100.0) if prev_close != 0 else 0.0

            return {
                "provider": provider,
                "symbol": symbol,
                "lastPrice": round(last_close, 4 if provider in ("binance", "forex", "fx") else 2),
                "change": round(change, 4 if provider in ("binance", "forex", "fx") else 2),
                "changePercent": round(change_percent, 2)
            }
        except Exception:
            _remember_quote_failure(failure_key, time.monotonic())
            return {
                "provider": provider,
                "symbol": symbol,
                "lastPrice": None,
                "change": None,
                "changePercent": None
            }

    with ThreadPoolExecutor(max_workers=16) as executor:
        # İstek bağlamı taşınır ki sağlayıcı çağrıları perf loguna yazılsın.
        results = list(executor.map(carry_request_context(fetch_single_quote), item_pairs))

    return results



@router.get("/coverage")
def get_market_coverage(
    provider: str = Query(..., min_length=1, max_length=16, pattern=r"^[a-z]+$"),
    symbol: str = Query(..., min_length=1, max_length=32, pattern=r"^[A-Za-z0-9./^=_-]+$"),
    timeframe: str = Query(..., pattern=r"^(1m|5m|15m|1h|4h|1d|1w|1mo)$"),
    principal: MarketPrincipal = Depends(rate_limited_principal),
):
    """
    Bir zaman dilimi için önbellekteki tarih aralığını döndürür.

    Replay sırasında zaman dilimi değiştirilirken, hedef tarihin o
    çözünürlükte var olup olmadığını veri indirmeden kontrol etmek için
    kullanılır. Önbellek yoksa `available: false` döner — bu "veri yok"
    değil "bilinmiyor" demektir, istemci buna dayanarak engelleme yapmaz.

    Yalnızca replay kullanır; replay misafire kapalı olduğundan bu uç da kapalı.
    """
    if principal.is_guest:
        raise _guest_forbidden("Replay misafir modunda kullanılamaz. Giriş yapın.")
    try:
        coverage = loader.get_coverage(provider, symbol, timeframe)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if coverage is None:
        return {"available": False, "provider": provider, "symbol": symbol.upper(), "timeframe": timeframe}
    return {"available": True, "provider": provider, "symbol": symbol.upper(), "timeframe": timeframe, **coverage}


def _candles_response(df) -> JSONResponse:
    """Mum listesini FastAPI'nin genel kodlayıcısından GEÇİRMEDEN döndürür.

    Endpoint düz bir liste döndürdüğünde FastAPI her elemanı
    `jsonable_encoder` ile tek tek dolaşıyor. Mumlar zaten yalnızca düz
    int/float/str içerdiği için bu iş tamamen boşa: 20.000 mumluk bir yanıtta
    kodlayıcı ~0,5–1 sn, doğrudan JSON'a çevirmek ~0,25 sn sürüyor. Çıktı
    birebir aynıdır.
    """
    return JSONResponse(content=_to_chart_candles(df))


def _to_chart_candles(df) -> list[dict]:
    """
    DataFrame'i lightweight-charts'ın beklediği biçime çevirir (zaman = saniye).

    En eski muma çapalanan pencerede (bkz. loader `_prepend_display_fill`) her
    mum, geldiği zaman dilimini `tf` alanıyla taşır; istemci görsel dolgunun
    nerede bittiğini buradan anlar. Diğer pencerelerde alan hiç eklenmez.

    Dönüşüm VEKTÖRELDİR. Eskiden `df.iterrows()` ile satır satır dönülüyordu ve
    bu, önbellek tamamen sıcakken bile isteğin en pahalı adımıydı: pandas her
    satır için bir Series kurduğundan 20.000 mumluk bir 1h yanıtı 2,0 s,
    100.000 mumluk bir 5dk yanıtı 9,3 s sürüyordu (aynı parquet'i diskten okumak
    yalnızca 0,1 s). "Zaman dilimi geçişleri yavaş" şikâyetinin ağ ile ilgisi
    olmayan kısmı buydu; sütunları toplu çevirip `zip` ile gezmek aynı işi
    milisaniyeler içinde yapar.
    """
    if df is None or df.empty:
        note_rows(0)
        return []

    # Kaç mum döndüğü performans logunda görünsün: süreyi tek başına okumak
    # yanıltıcı, 2 sn'de 5.000 mum ile 2 sn'de 50 mum aynı şey değil.
    note_rows(len(df))

    # `.timestamp()` satır başına çağrılmak yerine tüm sütun için tek seferde:
    # int64 nanosaniye gösterimini saniyeye bölmek aynı sonucu verir.
    times = (df["timestamp"].values.astype("datetime64[s]").astype("int64")).tolist()
    opens = df["open"].astype(float).tolist()
    highs = df["high"].astype(float).tolist()
    lows = df["low"].astype(float).tolist()
    closes = df["close"].astype(float).tolist()
    volumes = df["volume"].astype(float).tolist()

    if SOURCE_TIMEFRAME_COLUMN in df.columns:
        sources = df[SOURCE_TIMEFRAME_COLUMN].astype(str).tolist()
        return [
            {"time": t, "open": o, "high": h, "low": lo, "close": c, "volume": v, "tf": tf}
            for t, o, h, lo, c, v, tf in zip(
                times, opens, highs, lows, closes, volumes, sources
            )
        ]

    return [
        {"time": t, "open": o, "high": h, "low": lo, "close": c, "volume": v}
        for t, o, h, lo, c, v in zip(times, opens, highs, lows, closes, volumes)
    ]


@router.get("/window")
def get_market_window(
    provider: str = Query(..., min_length=1, max_length=16, pattern=r"^[a-z]+$"),
    symbol: str = Query(..., min_length=1, max_length=32, pattern=r"^[A-Za-z0-9./^=_-]+$"),
    timeframe: str = Query(..., pattern=r"^(1m|5m|15m|1h|4h|1d|1w|1mo)$"),
    anchor: int = Query(..., description="Pencerenin merkezi — saniye cinsinden unix zaman damgası"),
    bars_before: int = Query(WINDOW_BARS_BEFORE, gt=0, le=5000, description="Çapanın gerisindeki mum sayısı"),
    bars_after: int = Query(WINDOW_BARS_AFTER, gt=0, le=5000, description="Çapanın ilerisindeki mum sayısı"),
    principal: MarketPrincipal = Depends(rate_limited_principal),
):
    """
    `anchor` etrafındaki sabit sayıda mumu döndürür — replay'de zaman dilimi
    değiştirmek için.

    `/data`'dan farkı: maliyeti çapanın ne kadar geride olduğuna bağlı DEĞİLDİR.
    `/data` bitişik bir parquet önbelleği tuttuğu için uzak bir tarih istendiğinde
    aradaki tüm boşluğu indiriyor (15dk'da 2019 için ~210 sayfa, dakikalar).
    Burada her zaman `bars_before + bars_after` mum çekilir — ölçümde 2019 da
    2022 de 0,65 s.

    Çapa, sağlayıcının bu zaman dilimindeki geçmişinden eskiyse pencerenin
    TAMAMI çapanın ilerisinde döner (bu dilimde ulaşılabilen en eski muma
    çapalanmış hâli, bkz. loader `_earliest_window`); ikincil bir kaynaktan
    (Twelve Data) dolgu yapılmaz — istemci bunu görüp replay konumunu oraya
    taşır ve uyarı gösterir. Pencerenin GERİSİNE, salt görsel süreklilik için
    bir üst zaman diliminden küçük bir dolgu eklenir (bkz. loader
    `_prepend_display_fill`); o durumda her mum geldiği dilimi `tf` alanıyla
    taşır (bkz. `_to_chart_candles`).
    """
    # Canlı grafiğin geçmiş derinleştirmesi de bu ucu kullandığı için misafire
    # açık; yalnızca zaman dilimi sınırlı.
    _require_guest_timeframe(principal, timeframe)
    try:
        df = loader.get_window(
            provider_name=provider,
            symbol=symbol,
            timeframe=timeframe,
            anchor=datetime.utcfromtimestamp(anchor),
            bars_before=bars_before,
            bars_after=bars_after,
        )
    except SymbolNotFoundError as exc:
        raise symbol_not_found_error(exc) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.exception("Piyasa penceresi yüklenemedi")
        raise HTTPException(
            status_code=502,
            detail="Piyasa verisi yüklenemedi. Lütfen biraz sonra tekrar deneyin.",
        ) from exc

    return _candles_response(df)


@router.get("/data")
def get_market_data(
    provider: str = Query(..., min_length=1, max_length=16, pattern=r"^[a-z]+$"),
    symbol: str = Query(..., min_length=1, max_length=32, pattern=r"^[A-Za-z0-9./^=_-]+$"),
    timeframe: str = Query(..., pattern=r"^(1m|5m|15m|1h|4h|1d|1w|1mo)$"),
    start: Optional[str] = Query(None, description="Start date (YYYY-MM-DD or YYYY-MM-DD HH:MM:SS)"),
    end: Optional[str] = Query(None, description="End date (YYYY-MM-DD or YYYY-MM-DD HH:MM:SS). Defaults to now."),
    principal: MarketPrincipal = Depends(rate_limited_principal),
):
    _require_guest_timeframe(principal, timeframe)
    # İstemciden gelen boş dizgileri işle
    start = start if (start and start.strip()) else None
    end = end if (end and end.strip()) else None

    if end:
        try:
            end_dt = datetime.strptime(end, "%Y-%m-%d")
        except ValueError:
            try:
                end_dt = datetime.strptime(end, "%Y-%m-%d %H:%M:%S")
            except ValueError:
                raise HTTPException(
                    status_code=400, 
                    detail="Invalid end date format. Use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS."
                )
    else:
        end_dt = utc_now()

    if start:
        try:
            start_dt = datetime.strptime(start, "%Y-%m-%d")
        except ValueError:
            try:
                start_dt = datetime.strptime(start, "%Y-%m-%d %H:%M:%S")
            except ValueError:
                raise HTTPException(
                    status_code=400, 
                    detail="Invalid start date format. Use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS."
                )
    else:
        # Zaman dilimine göre varsayılan pencere. Açılış ısıtması da aynı
        # pencereyi yüklediği için tek yerde tanımlı (bkz. data/warmup.py).
        start_dt = default_history_start(timeframe, end_dt)

    try:
        df = loader.load_data(
            provider_name=provider,
            symbol=symbol,
            timeframe=timeframe,
            start_time=start_dt,
            end_time=end_dt
        )
        return _candles_response(df)

    except SymbolNotFoundError as exc:
        raise symbol_not_found_error(exc) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.exception("Piyasa verisi yüklenemedi")
        raise HTTPException(
            status_code=502,
            detail="Piyasa verisi yüklenemedi. Lütfen biraz sonra tekrar deneyin.",
        ) from exc
