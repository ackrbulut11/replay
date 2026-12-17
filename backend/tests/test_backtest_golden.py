"""Backtest motoru golden testi.

Sabit tohumlu sentetik veride bütün şablonların işlem listesi ve metrikleri,
motor optimizasyonlarından ÖNCE üretilmiş referansla (`backtest_golden.json`)
birebir karşılaştırılır. Performans çalışması sonucu değiştirmemelidir.

Referansı yeniden üretmek (yalnızca bilinçli bir semantik değişiklikte, ve
`EVALUATION_CACHE_VERSION` ile birlikte):
    python -m tests.test_backtest_golden --regen
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import unittest

import numpy as np
import pandas as pd

from app.engines.strategy_engine import StrategyEngine
from app.rules.templates import STRATEGY_TEMPLATES

GOLDEN_PATH = os.path.join(os.path.dirname(__file__), "backtest_golden.json")


def synthetic_ohlcv(n: int, seed: int) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    # Rejim değişimli rastgele yürüyüş: trend + yatay dönemler, hacim dalgalı.
    drift = np.repeat(rng.normal(0, 0.0008, n // 400 + 1), 400)[:n]
    ret = drift + rng.normal(0, 0.01, n)
    close = 100 * np.exp(np.cumsum(ret))
    open_ = np.concatenate([[100.0], close[:-1]]) * (1 + rng.normal(0, 0.002, n))
    high = np.maximum(open_, close) * (1 + np.abs(rng.normal(0, 0.004, n)))
    low = np.minimum(open_, close) * (1 - np.abs(rng.normal(0, 0.004, n)))
    volume = rng.lognormal(10, 0.5, n)
    ts = pd.date_range("2022-01-01", periods=n, freq="1h")
    return pd.DataFrame({
        "timestamp": ts, "open": open_, "high": high,
        "low": low, "close": close, "volume": volume,
    })


def _round(obj):
    if isinstance(obj, float):
        return round(obj, 6)
    if isinstance(obj, dict):
        return {k: _round(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_round(v) for v in obj]
    return obj


def digest(result: dict) -> str:
    blob = json.dumps(_round(result), sort_keys=True, default=str)
    return hashlib.sha256(blob.encode()).hexdigest()


def compute_all() -> dict[str, str]:
    engine = StrategyEngine()
    out: dict[str, str] = {}
    cases = [("kisa", synthetic_ohlcv(3000, 7), False), ("kisa_short", synthetic_ohlcv(3000, 11), True)]
    for label, df, short in cases:
        for template in STRATEGY_TEMPLATES:
            strategy = {**template["strategy"], "id": template["key"], "name": template["name"]}
            try:
                res = engine.evaluate(strategy, df, allow_short=True if short else None)
            except Exception as exc:  # hata mesajı da referansın parçası
                out[f"{label}:{template['key']}"] = "HATA:" + str(exc)
                continue
            out[f"{label}:{template['key']}"] = digest(res)
    return out


class TestBacktestGolden(unittest.TestCase):
    def test_sonuclar_referansla_ayni(self) -> None:
        with open(GOLDEN_PATH, encoding="utf-8") as fh:
            golden = json.load(fh)
        current = compute_all()
        self.assertEqual(sorted(golden), sorted(current))
        diffs = [k for k in golden if golden[k] != current[k]]
        self.assertEqual(diffs, [], f"Referanstan sapan şablonlar: {diffs}")


if __name__ == "__main__":
    if "--regen" in sys.argv:
        with open(GOLDEN_PATH, "w", encoding="utf-8") as fh:
            json.dump(compute_all(), fh, indent=1, sort_keys=True)
        print("yazıldı:", GOLDEN_PATH)
    else:
        unittest.main()
