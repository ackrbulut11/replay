"""
Standart API hata gövdesi.

FastAPI'nin varsayılan hata gövdesi yalnızca ``{"detail": "..."}``. Arayüz
bundan hatanın KAYNAĞINI (veri sağlayıcı mı, strateji mi, sunucu mu) ve
yeniden denemenin anlamlı olup olmadığını çıkaramıyor, durum kodundan tahmin
etmek zorunda kalıyordu — ve "aralıkta veri yok" (boş sonuç) ile "sunucu
çöktü" (hata) aynı kırmızı kutuda gösteriliyordu.

``AppHTTPException`` ile atılan hatalar şu gövdeyle döner::

    {"detail": "...", "code": "data_range_empty", "message": "...",
     "source": "data", "retryable": false}

``detail`` geriye uyumluluk için korunur (eski istemciler ve testler onu
okur). ``code`` makine tarafından okunur ve sabittir: arayüz davranışı
(ör. 404 ``data_range_empty`` → boş durum) metne değil koda bağlanır.

Düz ``HTTPException``, doğrulama (422) ve yakalanmamış hatalar da
``install_error_handlers`` ile aynı gövdeyi alır; kod/kaynak durum kodundan
türetilir (bkz. ``defaults_for_status``).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Literal, Optional

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

ErrorSource = Literal["data", "strategy", "server", "network"]

logger = logging.getLogger(__name__)


class AppHTTPException(HTTPException):
    """Kaynak, sabit kod ve yeniden denenebilirlik taşıyan HTTP hatası."""

    def __init__(
        self,
        status_code: int,
        message: str,
        *,
        code: str,
        source: ErrorSource,
        retryable: bool,
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        super().__init__(status_code=status_code, detail=message, headers=headers)
        self.code = code
        self.source = source
        self.retryable = retryable

    def body(self) -> dict:
        return {
            "detail": self.detail,
            "code": self.code,
            "message": self.detail,
            "source": self.source,
            "retryable": self.retryable,
        }


async def app_http_exception_handler(request: Request, exc: AppHTTPException) -> JSONResponse:
    """``AppHTTPException``'ı standart gövdeye çevirir (main.py'de kayıtlı)."""
    return JSONResponse(status_code=exc.status_code, content=exc.body(), headers=exc.headers)


# --- Düz HTTPException, doğrulama ve beklenmeyen hatalar için standart gövde ---
#
# 56 uç hâlâ düz ``HTTPException`` atıyor ve Pydantic doğrulama hataları
# (422) ile yakalanmamış istisnalar (düz metin "Internal Server Error")
# standart alanları hiç taşımıyordu. Arayüz bunlar için durum kodundan tahmin
# yürütüyordu (frontend ``guessFromStatus``). Aşağıdaki işleyiciler AYNI
# tahmin tablosunu sunucuda uygular: tek tek her ``raise`` satırını
# değiştirmeden bütün uçlar ``{code, message, source, retryable}`` taşır.
# ``detail`` değişmeden kalır (liste/sözlük olsa bile) — eski istemciler onu
# okumaya devam eder.

_STATUS_DEFAULTS: Dict[int, tuple] = {
    400: ("bad_request", "strategy", False),
    401: ("unauthorized", "server", False),
    403: ("forbidden", "server", False),
    404: ("not_found", "data", False),
    405: ("method_not_allowed", "server", False),
    409: ("conflict", "server", False),
    413: ("payload_too_large", "strategy", False),
    422: ("validation_error", "strategy", False),
    429: ("rate_limited", "server", True),
    502: ("provider_unavailable", "data", True),
    503: ("service_unavailable", "server", True),
    504: ("upstream_timeout", "network", True),
}


def defaults_for_status(status_code: int) -> tuple:
    """Durum kodu için (code, source, retryable) varsayılanı."""
    if status_code in _STATUS_DEFAULTS:
        return _STATUS_DEFAULTS[status_code]
    if status_code >= 500:
        return (f"http_{status_code}", "server", True)
    return (f"http_{status_code}", "server", False)


def _message_from_detail(detail: Any) -> str:
    """``detail`` (metin, {message, errors} sözlüğü ya da liste) → okunur tek satır.

    Strateji kaydında ``detail = {"message": "Strateji geçersiz", "errors":
    [...]}`` dönüyor; arayüz bunu ham JSON olarak basıyordu. Mesaja hataların
    kendisi de eklenir ki kullanıcı neyi düzelteceğini görsün.
    """
    if isinstance(detail, str):
        return detail
    if isinstance(detail, dict):
        head = str(detail.get("message") or "İstek reddedildi")
        errors = detail.get("errors")
        if isinstance(errors, list) and errors:
            return f"{head}: " + "; ".join(str(e) for e in errors[:5])
        return head
    if isinstance(detail, list) and detail:
        return "; ".join(str(e) for e in detail[:5])
    return "İstek reddedildi"


def _validation_message(errors: list) -> str:
    parts = []
    for err in errors[:5]:
        loc = ".".join(str(x) for x in err.get("loc", ()) if x not in ("body", "query", "path"))
        msg = err.get("msg", "geçersiz değer")
        parts.append(f"{loc}: {msg}" if loc else str(msg))
    return "Geçersiz istek — " + "; ".join(parts) if parts else "Geçersiz istek"


async def http_exception_handler(request: Request, exc: Any) -> JSONResponse:
    """Düz ``HTTPException`` → standart gövde (``detail`` aynen korunur)."""
    if isinstance(exc, AppHTTPException):
        return await app_http_exception_handler(request, exc)
    code, source, retryable = defaults_for_status(exc.status_code)
    body = {
        "detail": exc.detail,
        "code": code,
        "message": _message_from_detail(exc.detail),
        "source": source,
        "retryable": retryable,
    }
    return JSONResponse(status_code=exc.status_code, content=body, headers=getattr(exc, "headers", None))


async def validation_exception_handler(request: Request, exc: Any) -> JSONResponse:
    """Pydantic 422 → standart gövde; ``detail`` FastAPI'nin listesi olarak kalır."""
    from fastapi.encoders import jsonable_encoder

    errors = exc.errors()
    return JSONResponse(
        status_code=422,
        content={
            "detail": jsonable_encoder(errors),
            "code": "validation_error",
            "message": _validation_message(errors),
            "source": "strategy",
            "retryable": False,
        },
    )


async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Yakalanmamış istisna → 500 + standart gövde (eskiden düz metin)."""
    logger.exception("Yakalanmamış hata: %s %s", request.method, request.url.path)
    message = "Sunucuda beklenmeyen bir hata oluştu. Lütfen tekrar deneyin."
    return JSONResponse(
        status_code=500,
        content={"detail": message, "code": "internal_error", "message": message,
                 "source": "server", "retryable": True},
    )


def install_error_handlers(app: Any) -> None:
    """Bütün standart hata işleyicilerini uygulamaya kaydeder (main.py)."""
    from fastapi.exceptions import RequestValidationError
    from starlette.exceptions import HTTPException as StarletteHTTPException

    app.add_exception_handler(AppHTTPException, app_http_exception_handler)
    app.add_exception_handler(StarletteHTTPException, http_exception_handler)
    app.add_exception_handler(RequestValidationError, validation_exception_handler)
    app.add_exception_handler(Exception, unhandled_exception_handler)

    from app.data.providers.base import SymbolNotFoundError

    app.add_exception_handler(SymbolNotFoundError, symbol_not_found_handler)


def symbol_not_found_error(exc: Exception) -> AppHTTPException:
    """Sağlayıcının "böyle sembol yok" cevabı → 404 ``symbol_not_found``.

    Boş aralıktan (``data_range_empty``) ayrı bir koddur: aralığı değiştirmek
    işe yaramaz, sembolün kendisi yanlış.
    """
    return AppHTTPException(404, str(exc), code="symbol_not_found", source="data", retryable=False)


async def symbol_not_found_handler(request: Request, exc: Exception) -> JSONResponse:
    """Route'un yakalamadığı ``SymbolNotFoundError`` da 500 değil 404 olsun."""
    return await app_http_exception_handler(request, symbol_not_found_error(exc))
