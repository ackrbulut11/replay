"""
NaN/Infinity'ye dayanıklı JSON yanıtı.

Starlette'in ``JSONResponse``'u ``allow_nan=False`` ile serileştirir: yanıtın
HERHANGİ bir yerinde tek bir ``float('nan')`` ya da ``inf`` varsa istek 500
ile düşer (doğrulandı: FastAPI 0.141). JSON'da NaN/Infinity diye bir değer
yoktur; ``allow_nan=True`` ise geçersiz JSON üretir ve tarayıcının
``JSON.parse``'ı onu reddeder.

Sözleşme: **tanımsız sayı → ``null``.** Performans raporu bunu zaten kendi
içinde yapıyor (bkz. reports/performance_report.py), ama mum verisinde,
sinyal fiyatlarında ya da yeni eklenen bir alanda kaçan tek bir NaN bütün
yanıtı düşürmemeli. Hızlı yol değişmez: önce normal serileştirme denenir,
yalnızca başarısız olursa yapı temizlenip yeniden denenir.
"""

from __future__ import annotations

import json
import math
from typing import Any

from fastapi.responses import JSONResponse


def sanitize_non_finite(value: Any) -> Any:
    """NaN/±Infinity float'ları ``None`` yapar (iç içe dict/list/tuple dahil)."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: sanitize_non_finite(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [sanitize_non_finite(v) for v in value]
    return value


def _dumps(content: Any) -> bytes:
    return json.dumps(
        content, ensure_ascii=False, allow_nan=False, indent=None, separators=(",", ":"),
    ).encode("utf-8")


class SafeJSONResponse(JSONResponse):
    """Varsayılan yanıt sınıfı (main.py ``default_response_class``)."""

    def render(self, content: Any) -> bytes:
        try:
            return _dumps(content)
        except ValueError:
            return _dumps(sanitize_non_finite(content))
