"""
Backtest motoru benchmark'ı (tekrarlanabilir) + golden özet üretici.

Yalnızca yerel parquet önbelleğini okur (ağ yok). Senaryolar:
  tek      — tek parite, 20.000 bar (BTCUSDT 1h), bütün şablonlar
  uzun     — tek parite, uzun aralık (BTCUSDT 5m, 100.000 bar), 3 şablon
  coklu    — 10 parite, evaluate_batch (thread havuzu), 1 şablon
  yukle    — yalnızca veri yükleme (parquet → DataFrame)

Her senaryo `--tekrar` kez koşulur, en iyi ve medyan süre ile tracemalloc tepe
belleği yazılır. `--golden dosya.json` her (şablon, veri) için işlem listesi ve
metriklerin SHA-256 özetini yazar; optimizasyon öncesi/sonrası karşılaştırmak için.

Kullanım (repo kökünden):
    backend\\.venv\\Scripts\\python.exe scripts/bench_backtest.py
    backend\\.venv\\Scripts\\python.exe scripts/bench_backtest.py --golden golden.json
    backend\\.venv\\Scripts\\python.exe scripts/bench_backtest.py --profil tek
"""

from __future__ import annotations

import argparse
import cProfile
import hashlib
import json
import os
import pstats
import statistics
import sys
import time
import tracemalloc

os.environ.setdefault("PERF_LOG", "false")
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend"))

import pandas as pd  # noqa: E402

from app.engines.strategy_engine import StrategyEngine  # noqa: E402
from app.rules.templates import STRATEGY_TEMPLATES  # noqa: E402

MULTI_SYMBOLS = [
    "BTCUSDT", "ETHUSDT", "BNBUSDT", "ADAUSDT", "DOGEUSDT",
    "DOTUSDT", "AVAXUSDT", "ATOMUSDT", "ETCUSDT", "APTUSDT",
]
LONG_KEYS = ["ema_cross", "macd_momentum", "squeeze_breakout"]
EPOCH = pd.Timestamp("2010-01-01").to_pydatetime()
NOW = pd.Timestamp("2100-01-01").to_pydatetime()


def _load(symbol: str, tf: str) -> pd.DataFrame:
    # BENCH_DATA_DIR: başka bir checkout'u (örn. eski commit'in worktree'si)
    # aynı veriyle ölçmek için; parquet önbelleği git'te değil.
    base = os.environ.get("BENCH_DATA_DIR") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "backend", "storage", "market_data",
    )
    path = os.path.join(base, "binance", f"{symbol}_{tf}.parquet")
    return pd.read_parquet(path)


class ParquetLoader:
    """Ağsız, deterministik yükleyici: yalnızca yerel parquet'i okur."""

    def load_data(self, provider_name, symbol, timeframe, start_time=None, end_time=None):
        return _load(symbol, timeframe)


def _strategy(template: dict) -> dict:
    return {**template["strategy"], "id": template["key"], "name": template["name"]}


def _digest(res: dict) -> str:
    """İşlem listesi + metriklerin kararlı özeti (ayrıntı için tam JSON)."""
    body = {k: v for k, v in res.items() if k != "from_cache"}
    blob = json.dumps(body, sort_keys=True, default=str, allow_nan=True)
    return hashlib.sha256(blob.encode()).hexdigest()


def scenario_single(engine: StrategyEngine, golden: dict | None) -> None:
    df = _load("BTCUSDT", "1h")
    for template in STRATEGY_TEMPLATES:
        res = engine.evaluate(_strategy(template), df)
        if golden is not None:
            golden[f"tek:{template['key']}"] = _digest(res)


def scenario_long(engine: StrategyEngine, golden: dict | None) -> None:
    df = _load("BTCUSDT", "5m")
    for template in STRATEGY_TEMPLATES:
        if template["key"] in LONG_KEYS:
            res = engine.evaluate(_strategy(template), df)
            if golden is not None:
                golden[f"uzun:{template['key']}"] = _digest(res)


def scenario_multi(engine: StrategyEngine, golden: dict | None) -> None:
    template = next(t for t in STRATEGY_TEMPLATES if t["key"] == "ema_cross")
    results = engine.evaluate_batch(
        _strategy(template), MULTI_SYMBOLS, "binance", "1h", ParquetLoader(),
        EPOCH, NOW, limit_bars=0,
    )
    if golden is not None:
        golden["coklu:ema_cross"] = hashlib.sha256(
            json.dumps(results, sort_keys=True, default=str).encode()
        ).hexdigest()


def scenario_load(engine: StrategyEngine, golden: dict | None) -> None:
    for symbol in MULTI_SYMBOLS:
        _load(symbol, "1h")


SCENARIOS = {
    "tek": scenario_single,
    "uzun": scenario_long,
    "coklu": scenario_multi,
    "yukle": scenario_load,
}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tekrar", type=int, default=3)
    parser.add_argument("--senaryo", nargs="*", default=list(SCENARIOS))
    parser.add_argument("--golden", help="golden özet JSON'unu bu dosyaya yaz")
    parser.add_argument("--profil", choices=list(SCENARIOS), help="cProfile ile bu senaryoyu profille")
    parser.add_argument("--json", help="sonuçları JSON olarak yaz")
    args = parser.parse_args()

    engine = StrategyEngine()

    if args.profil:
        profiler = cProfile.Profile()
        profiler.enable()
        SCENARIOS[args.profil](engine, None)
        profiler.disable()
        pstats.Stats(profiler).sort_stats("cumulative").print_stats(35)
        pstats.Stats(profiler).sort_stats("tottime").print_stats(25)
        return

    golden: dict | None = {} if args.golden else None
    rows = []
    print(f"{'senaryo':8} {'en iyi sn':>10} {'medyan sn':>10} {'tepe bellek MB':>15}")
    for name in args.senaryo:
        fn = SCENARIOS[name]
        fn(engine, None)  # ısınma (import, ilk parquet okuması)
        times = []
        for _ in range(args.tekrar):
            t0 = time.perf_counter()
            fn(engine, None)
            times.append(time.perf_counter() - t0)
        tracemalloc.start()
        fn(engine, golden)
        peak = tracemalloc.get_traced_memory()[1] / 1e6
        tracemalloc.stop()
        row = {"senaryo": name, "en_iyi": min(times), "medyan": statistics.median(times), "tepe_mb": peak}
        rows.append(row)
        print(f"{name:8} {row['en_iyi']:10.3f} {row['medyan']:10.3f} {peak:15.1f}", flush=True)

    if args.golden:
        with open(args.golden, "w", encoding="utf-8") as fh:
            json.dump(golden, fh, indent=1, sort_keys=True)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(rows, fh, indent=1)


if __name__ == "__main__":
    main()
