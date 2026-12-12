"""
Tekli strateji testinin (evaluate) sonucunu yeniden kullanma.

Aynı test aynı veriyle ikinci kez çalıştırıldığında bar-bar değerlendirme
döngüsünü baştan koşmak yerine `strategy_evaluations`'da zaten kayıtlı olan
sonuç döndürülür. Kayıt her (kullanıcı, strateji, sağlayıcı, sembol, zaman
dilimi) için tek satır olduğundan ayrı bir önbellek tablosu gerekmiyor: satıra
yalnızca hangi girdilerden üretildiğini söyleyen bir parmak izi eklendi.

Parmak izi, sonucu belirleyen HER ŞEYİ kapsar; biri değişirse sonuç yeniden
hesaplanır:
  - stratejinin tamamı (kurallar, parametreler, maliyetler, TP/SL, ad...),
  - istek (aralık, mum limiti, short, parametre override'ları, bakiye,
    pozisyon boyutu),
  - değerlendirilen verinin İÇERİĞİ — yalnızca ilk/son zaman damgası değil,
    her satır. Oluşmakta olan son mumun fiyatı değişince ya da sağlayıcı
    geçmişe dönük düzeltme yapınca (bölünme ayarlaması) iz değişir,
  - çoklu zaman dilimi filtrelerinin verisi,
  - motor sürümü: değerlendirme mantığı değişince eski izler geçersiz
    kalmalı. `EVALUATION_CACHE_VERSION` elle artırılır; ayrıca Render'ın her
    dağıtımda verdiği `RENDER_GIT_COMMIT` de karıştırılır, böylece yeni bir
    sürüm hiçbir zaman eski kodun ürettiği sonucu servis etmez.

Lookahead açısından: bu yalnızca "aynı girdi → aynı çıktı" eşitliğini kullanır,
değerlendirmenin kendisine dokunmaz.
"""

from __future__ import annotations

import hashlib
import json
import os
from typing import Any, Mapping, Optional

import pandas as pd

# Değerlendirme sonucunun anlamını değiştiren her motor değişikliğinde artırın
# (yürütme kuralı, metrik formülü, sinyal biçimi...). Yerelde git commit'i
# ortam değişkeni olarak gelmediği için tek koruma budur.
EVALUATION_CACHE_VERSION = 1

_FRAME_COLUMNS = ("timestamp", "open", "high", "low", "close", "volume")


def _code_version() -> str:
    return f"{EVALUATION_CACHE_VERSION}:{os.environ.get('RENDER_GIT_COMMIT', '')}"


def frame_digest(df: Optional[pd.DataFrame]) -> str:
    """
    Bir mum çerçevesinin içerik özeti.

    `hash_pandas_object` vektörel çalışır (100.000 satır milisaniyeler); satır
    sırası da özete girer. Yalnızca OHLCV + zaman sütunları kullanılır:
    yükleyicinin eklediği yardımcı sütunlar sonucu etkilemez ve özeti
    gereksiz yere oynatmamalı.
    """
    if df is None:
        return "none"
    if df.empty:
        return "empty"
    cols = [c for c in _FRAME_COLUMNS if c in df.columns]
    row_hashes = pd.util.hash_pandas_object(df[cols], index=False).to_numpy()
    h = hashlib.sha256()
    h.update(",".join(cols).encode())
    h.update(str(len(df)).encode())
    h.update(row_hashes.tobytes())
    return h.hexdigest()


def compute_evaluation_fingerprint(
    strategy: Mapping[str, Any],
    request: Mapping[str, Any],
    df: pd.DataFrame,
    multi_tf_data: Optional[Mapping[str, pd.DataFrame]] = None,
) -> str:
    """Sonucu belirleyen tüm girdilerin SHA-256 özeti (hex, 64 karakter)."""
    payload = {
        "v": _code_version(),
        # default=str: datetime gibi JSON'a doğrudan girmeyen alanlar için.
        "strategy": strategy,
        "request": request,
        "data": frame_digest(df),
        "multi_tf": {tf: frame_digest(frame) for tf, frame in sorted((multi_tf_data or {}).items())},
    }
    encoded = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()
