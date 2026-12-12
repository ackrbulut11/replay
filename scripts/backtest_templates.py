"""
Hazır strateji şablonlarını gerçek geçmiş veride toplu test eder.

Her şablon, seçilen sembollerde 1h ve 4h için platformun saklayabildiği EN UZUN
geçmişle (RETENTION_1H / RETENTION_4H tavanı; sağlayıcının verebildiği kadar)
değerlendirilir. Değerlendirme uygulamanın kendisiyle aynı yoldan geçer
(`loader` tekili + `StrategyEngine.evaluate`), yani maliyetler, bar_delay ve
gap-duyarlı TP/SL birebir aynıdır.

Kullanım (repo kökünden):
    backend\\.venv\\Scripts\\python.exe scripts/backtest_templates.py --out sonuc.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import datetime

os.environ.setdefault("PERF_LOG", "false")
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend"))

from app.data.loader import loader  # noqa: E402
from app.engines.strategy_engine import StrategyEngine  # noqa: E402
from app.rules.templates import STRATEGY_TEMPLATES  # noqa: E402

UNIVERSE = {
    "binance": ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT"],
    "nasdaq": ["QQQ", "AAPL", "NVDA", "MSFT", "TSLA"],
    "bist": ["THYAO", "ASELS", "GARAN", "AKBNK"],
}
TIMEFRAMES = ["1h", "4h"]


def _summary(result: dict) -> dict:
    perf = result.get("performance") or {}
    open_pos = result.get("open_position") or {}
    return {
        "total_bars": result["total_bars"],
        "trades": result["total_trades"],
        "win_rate": result["win_rate"],
        "return_pct": result["total_pnl_percent"],
        "max_dd_pct": perf.get("max_drawdown_pct"),
        "profit_factor": perf.get("profit_factor"),
        "sharpe": perf.get("sharpe_ratio"),
        "expectancy": perf.get("expectancy"),
        "bh_pct": (result.get("buy_and_hold") or {}).get("return_pct"),
        "outperf_pct": result.get("outperformance_pct"),
        "open_side": open_pos.get("side"),
        "open_pnl_pct": open_pos.get("unrealized_pnl_percent"),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    engine = StrategyEngine()
    rows: list[dict] = []
    datasets: list[dict] = []
    start = datetime(2010, 1, 1)
    end = datetime.utcnow()

    for provider, symbols in UNIVERSE.items():
        for symbol in symbols:
            for tf in TIMEFRAMES:
                t0 = time.time()
                try:
                    df = loader.load_data(provider, symbol, tf, start, end)
                except Exception as exc:  # sağlayıcı hatası tüm koşuyu durdurmasın
                    print(f"[veri yok] {provider}:{symbol} {tf}: {exc}", flush=True)
                    continue
                if df.empty:
                    print(f"[veri yok] {provider}:{symbol} {tf}", flush=True)
                    continue
                datasets.append({
                    "provider": provider, "symbol": symbol, "timeframe": tf,
                    "bars": len(df),
                    "first": str(df["timestamp"].iloc[0]),
                    "last": str(df["timestamp"].iloc[-1]),
                })
                for template in STRATEGY_TEMPLATES:
                    strategy = {**template["strategy"], "id": template["key"], "name": template["name"]}
                    try:
                        res = engine.evaluate(strategy, df)
                        row = _summary(res)
                        row["error"] = None
                    except Exception as exc:
                        row = {"error": str(exc)}
                    row.update({"key": template["key"], "provider": provider,
                                "symbol": symbol, "timeframe": tf})
                    rows.append(row)
                print(f"{provider}:{symbol} {tf} — {len(df)} bar, "
                      f"{len(STRATEGY_TEMPLATES)} strateji, {time.time() - t0:.1f} sn", flush=True)

    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump({
            "generated_at": end.isoformat() + "Z",
            "templates": [{"key": t["key"], "name": t["name"], "description": t["description"]}
                          for t in STRATEGY_TEMPLATES],
            "datasets": datasets,
            "results": rows,
        }, fh, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
