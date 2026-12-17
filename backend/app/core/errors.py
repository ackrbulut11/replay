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

Düz ``HTTPException`` atan uçlar değişmeden çalışır; frontend onlar için
durum kodundan tahmin yürütür (frontend/src/utils/errors.ts ``toAppError``).
"""

from __future__ import annotations

from typing import Dict, Literal, Optional

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

ErrorSource = Literal["data", "strategy", "server", "network"]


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
