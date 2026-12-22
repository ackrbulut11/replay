"""
Monte Carlo: aynı işlemler başka bir sırayla/bileşimle gelseydi ne olurdu?

Geçmiş testteki en büyük düşüş TEK bir sıralamanın sonucudur. İşlem getirileri
yerine koyarak yeniden çekilir (bootstrap) ve binlerce olası hesap eğrisi
üretilir; "beklemem gereken düşüş" bu dağılımdan okunur.

Varsayım: işlemler birbirinden bağımsızdır. Kayıpların kümelendiği stratejilerde
gerçek düşüş buradakinden kötü olabilir.
"""

from __future__ import annotations

from typing import Sequence

import numpy as np

MIN_TRADES = 10
MAX_TRADES = 5000
SIMULATIONS = 2000
# Yelpaze grafiğinde gösterilecek nokta sayısı.
_FAN_POINTS = 40
# Bellek tavanı: bir partide en fazla bu kadar hücre (ara dizilerle ≈20 MB).
_CHUNK_CELLS = 500_000
_BANDS = (5, 25, 50, 75, 95)
_DRAWDOWN_LEVELS = (10, 20, 30, 50)


def _returns(balances: Sequence[float]) -> np.ndarray:
    curve = np.asarray(balances, dtype=float)
    if curve.ndim != 1 or not np.isfinite(curve).all() or (curve[:-1] <= 0).any():
        raise ValueError("Bakiye eğrisi pozitif sayılardan oluşmalı")
    count = len(curve) - 1
    if count < MIN_TRADES:
        raise ValueError(f"Monte Carlo için en az {MIN_TRADES} kapanmış işlem gerekir")
    if count > MAX_TRADES:
        raise ValueError(f"En fazla {MAX_TRADES} işlem desteklenir")
    # Hesap sıfırın altına inemez; -%100'den kötü bir işlem hesabı bitirir.
    return np.maximum(curve[1:] / curve[:-1] - 1.0, -1.0)


def simulate(balances: Sequence[float], simulations: int = SIMULATIONS, seed: int = 7) -> dict:
    """Bakiye eğrisindeki işlem getirilerinden dağılım üretir.

    `balances`: başlangıç bakiyesi + her işlemden sonraki bakiye (raporun
    `equity_curve` alanı). `seed` sabittir: aynı test aynı sonucu göstersin.
    """
    returns = _returns(balances)
    count = len(returns)
    rng = np.random.default_rng(seed)
    points = np.unique(np.linspace(0, count, min(_FAN_POINTS, count + 1)).round().astype(int))

    paths, drawdowns = [], []
    chunk = max(1, _CHUNK_CELLS // (count + 1))
    for start in range(0, simulations, chunk):
        size = min(chunk, simulations - start)
        sample = returns[rng.integers(0, count, size=(size, count))]
        equity = np.concatenate([np.ones((size, 1)), np.cumprod(1.0 + sample, axis=1)], axis=1)
        drawdowns.append((1.0 - equity / np.maximum.accumulate(equity, axis=1)).max(axis=1))
        paths.append(equity[:, points])

    fan = (np.concatenate(paths) - 1.0) * 100.0
    falls = np.concatenate(drawdowns) * 100.0
    final = fan[:, -1]

    actual = np.r_[1.0, np.cumprod(1.0 + returns)]
    actual_fall = float((1.0 - actual / np.maximum.accumulate(actual)).max() * 100.0)

    def bands(values: np.ndarray) -> dict[str, float]:
        return {f"p{p}": round(float(v), 2) for p, v in zip(_BANDS, np.percentile(values, _BANDS))}

    return {
        "simulations": simulations,
        "trades": count,
        "return_pct": bands(final),
        "max_drawdown_pct": bands(falls),
        "actual_return_pct": round(float(actual[-1] - 1.0) * 100.0, 2),
        "actual_max_drawdown_pct": round(actual_fall, 2),
        "loss_probability_pct": round(float((final < 0).mean()) * 100.0, 1),
        "drawdown_probability_pct": {
            str(level): round(float((falls >= level).mean()) * 100.0, 1) for level in _DRAWDOWN_LEVELS
        },
        "fan": {
            "trade": points.tolist(),
            **{f"p{p}": [round(float(v), 2) for v in row]
               for p, row in zip(_BANDS, np.percentile(fan, _BANDS, axis=0))},
        },
    }
