"""Ayar bulma ve parametre taraması."""

from __future__ import annotations

import copy
import unittest

import numpy as np
import pandas as pd

from app.optimizer.parameter_search import (
    MAX_COMBINATIONS,
    SearchContext,
    _verdict,
    build_grid,
    combinations,
    evaluate_slice,
    measure,
    run_search,
    search_steps,
)
from app.optimizer.tunables import apply_values, list_tunables
from app.rules.templates import list_templates
from app.rules.validation import validate_strategy

VERDICTS = {"held", "weakened", "failed", "no_trades", "unprofitable"}


def _ind(name: str, period, **extra) -> dict:
    return {"type": "indicator", "name": name, "period": period, **extra}


def _strategy(**overrides) -> dict:
    base = {
        "parameters": [],
        "entry_rules": {"logic": "AND", "conditions": [
            {"left": _ind("EMA", 10), "operator": "cross_above", "right": _ind("EMA", 30)},
            {"logic": "OR", "conditions": [
                {"left": _ind("RSI", 14), "operator": ">", "right": {"type": "value", "value": 45}},
            ]},
        ]},
        "exit_rules": {"logic": "AND", "conditions": [
            {"left": _ind("EMA", 10), "operator": "cross_below", "right": _ind("EMA", 30)},
        ]},
        "timeframe_filters": [], "allow_short": False, "take_profit_pct": None, "stop_loss_pct": 5,
        "bar_delay": 1, "commission_bps": 0, "slippage_bps": 0,
    }
    base.update(overrides)
    return base


def _frame(n: int = 1200, seed: int = 3) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.normal(0, 0.01, n)) + 0.15 * np.sin(np.arange(n) / 25))
    open_ = np.r_[close[0], close[:-1]]
    return pd.DataFrame({
        "timestamp": pd.date_range("2024-01-01", periods=n, freq="h"),
        "open": open_, "high": np.maximum(open_, close) * 1.002,
        "low": np.minimum(open_, close) * 0.998, "close": close, "volume": 1000.0,
    })


class TestTunables(unittest.TestCase):
    def test_same_indicator_is_one_setting(self):
        items = {t["key"]: t for t in list_tunables(_strategy())}
        self.assertEqual(items["indicator:EMA:10"]["uses"], 2)  # giriş + çıkış
        self.assertIn("indicator:RSI:14", items)  # iç içe grubun içinden
        self.assertIn("value:RSI:45", items)
        self.assertIsNone(items["field:take_profit_pct"]["current"])

    def test_apply_changes_every_use_and_leaves_the_input_alone(self):
        strategy = _strategy()
        before = copy.deepcopy(strategy)
        # 10 → 30 yazılırken zaten 30 olan EMA'nın 50'ye gitmesi ikisini karıştırmamalı.
        changed = apply_values(strategy, {"indicator:EMA:10": 30, "indicator:EMA:30": 50, "field:stop_loss_pct": 3})
        self.assertEqual(strategy, before)
        for group in ("entry_rules", "exit_rules"):
            condition = changed[group]["conditions"][0]
            self.assertEqual((condition["left"]["period"], condition["right"]["period"]), (30, 50))
        self.assertEqual(changed["stop_loss_pct"], 3)

    def test_unknown_key_is_rejected(self):
        with self.assertRaises(ValueError):
            apply_values(_strategy(), {"indicator:EMA:999": 5})

    def test_expression_constant_and_slope_window(self):
        strategy = _strategy(exit_rules={"logic": "AND", "conditions": [
            {"left": {"type": "price", "field": "close"}, "operator": "<", "right": {
                "type": "expr", "op": "-", "left": _ind("EMA", 20),
                "right": {"type": "expr", "op": "*", "left": {"type": "value", "value": 2}, "right": _ind("ATR", 14)}}},
            {"left": _ind("EMA", 20), "operator": "falling", "right": {"type": "value", "value": 5}},
        ]})
        items = {t["key"]: t for t in list_tunables(strategy)}
        self.assertFalse(items["value:ATR:2"]["integer"])
        self.assertTrue(items["bars:EMA:5"]["integer"])
        changed = apply_values(strategy, {"value:ATR:2": 3.5, "bars:EMA:5": 8})
        first, second = changed["exit_rules"]["conditions"]
        self.assertEqual(first["right"]["right"]["left"]["value"], 3.5)
        self.assertEqual(second["right"]["value"], 8)

    def test_zero_is_structure_not_a_setting(self):
        strategy = _strategy(exit_rules={"logic": "AND", "conditions": [
            {"left": _ind("MACD", 12), "operator": "<", "right": {"type": "value", "value": 0}}]})
        self.assertNotIn("value:MACD:0", {t["key"] for t in list_tunables(strategy)})

    def test_every_template_has_usable_suggestions(self):
        """Hazır şablonların hepsi, önerilen aralıkla olduğu gibi taranabilmeli."""
        for template in list_templates():
            strategy = template["strategy"]
            tunables = list_tunables(strategy)
            self.assertTrue(tunables, template["key"])
            for tunable in tunables:
                with self.subTest(template=template["key"], key=tunable["key"]):
                    values = build_grid(strategy, {tunable["key"]: tunable["suggested"]})[tunable["key"]]
                    if tunable["current"] is not None:
                        self.assertTrue(any(abs(v - tunable["current"]) < 1e-6 for v in values), values)
                    for value in (values[0], values[-1]):
                        self.assertEqual(validate_strategy(apply_values(strategy, {tunable["key"]: value})), [])


class TestGrid(unittest.TestCase):
    def test_ends_are_included(self):
        axes = build_grid(_strategy(), {
            "indicator:EMA:10": {"min": 5, "max": 15, "step": 5},
            "field:stop_loss_pct": {"min": 0.1, "max": 0.3, "step": 0.1},
        })
        self.assertEqual(axes, {"indicator:EMA:10": [5, 10, 15], "field:stop_loss_pct": [0.1, 0.2, 0.3]})
        self.assertEqual(len(combinations(axes)), 9)

    def test_bad_ranges(self):
        good = {"min": 5, "max": 15, "step": 5}
        cases = {
            "boş": {},
            "bilinmeyen": {"param:yok": good},
            "adım sıfır": {"indicator:EMA:10": {"min": 5, "max": 15, "step": 0}},
            "ters": {"indicator:EMA:10": {"min": 15, "max": 5, "step": 1}},
            "sınır dışı": {"indicator:EMA:10": {"min": 5, "max": 100000, "step": 50000}},
            "sonsuz": {"indicator:EMA:10": {"min": 5, "max": float("inf"), "step": 1}},
            "tek değer": {"indicator:EMA:10": {"min": 5, "max": 5, "step": 1}},
            "çok fazla": {"field:stop_loss_pct": {"min": 1, "max": 50, "step": 0.01}},
            "çok ayar": {k: good for k in (
                "indicator:EMA:10", "indicator:EMA:30", "indicator:RSI:14", "field:stop_loss_pct")},
        }
        for name, ranges in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                build_grid(_strategy(), ranges)

    def test_total_combination_limit(self):
        spec = {"min": 2, "max": 100, "step": 1}
        with self.assertRaisesRegex(ValueError, str(MAX_COMBINATIONS)):
            build_grid(_strategy(), {"indicator:EMA:10": spec, "indicator:EMA:30": spec})


class TestSearch(unittest.TestCase):
    RANGES = {"indicator:EMA:10": {"min": 5, "max": 15, "step": 5}, "indicator:EMA:30": {"min": 20, "max": 40, "step": 10}}

    def _run(self, df: pd.DataFrame, **ctx) -> dict:
        strategy = _strategy()
        return run_search(strategy, build_grid(strategy, self.RANGES), SearchContext(df=df, min_trades=3, **ctx))

    def test_ranking_comes_from_training_only(self):
        """Test dilimindeki mumlar tamamen değişse de sıralama ve puanlar aynı kalmalı."""
        df = _frame()
        first = self._run(df)
        split = first["train_bars"] + (len(df) - first["train_bars"] - first["test_bars"])
        tampered = df.copy()
        tampered.loc[split:, ["open", "high", "low", "close"]] *= np.linspace(1, 5, len(df) - split)[:, None]
        second = self._run(tampered)

        self.assertEqual(first["cells"], second["cells"])
        self.assertEqual([r["values"] for r in first["top"]], [r["values"] for r in second["top"]])
        self.assertNotEqual([r["test"] for r in first["top"]], [r["test"] for r in second["top"]])

    def test_scores_are_sorted_and_periods_do_not_overlap(self):
        result = self._run(_frame())
        scores = [r["score"] for r in result["top"]]
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertLess(result["train_period"][1], result["test_period"][0])
        self.assertIn(result["verdict"], VERDICTS)

    def test_verdict(self):
        def verdict(train: float, test: float, trades: int = 12) -> str:
            row = {"train": {"return_pct": train}, "test": {"return_pct": test, "trades": trades}}
            return _verdict(row, train_bars=700, test_bars=300)

        self.assertEqual(verdict(70, 30), "held")
        self.assertEqual(verdict(70, 10), "weakened")
        self.assertEqual(verdict(70, -1), "failed")
        self.assertEqual(verdict(70, 0, trades=0), "no_trades")
        self.assertEqual(verdict(-5, 20), "unprofitable")

    def test_training_slice_never_sees_later_bars(self):
        """Üst zaman dilimi verisi de eğitim sonunda kesilir."""
        df = _frame(600)
        higher = df.iloc[::4].reset_index(drop=True)
        strategy = _strategy(timeframe_filters=[{"timeframe": "4h", "logic": "AND", "conditions": [
            {"left": {"type": "price", "field": "close", "timeframe": "4h"}, "operator": ">",
             "right": _ind("EMA", 5, timeframe="4h")}]}])
        changed = higher.copy()
        changed.loc[changed["timestamp"] >= df["timestamp"][400], "close"] = 1.0
        a = evaluate_slice(SearchContext(df=df, multi_tf_data={"4h": higher}), strategy, 60, 400)
        b = evaluate_slice(SearchContext(df=df, multi_tf_data={"4h": changed}), strategy, 60, 400)
        self.assertEqual(a["signals"], b["signals"])

    def test_too_few_trades_are_never_ranked(self):
        strategy = _strategy()
        result = run_search(
            strategy, build_grid(strategy, self.RANGES), SearchContext(df=_frame(), min_trades=10_000))
        self.assertEqual(result["top"], [])
        self.assertIsNone(result["verdict"])
        self.assertTrue(all(cell["score"] is None for cell in result["cells"]))

    def test_losing_open_position_counts(self):
        """Zararı kapatmayan ayar, zararını gizleyerek başa geçememeli."""
        n = 300
        close = np.r_[np.full(100, 100.0), np.linspace(101, 110, 20), np.linspace(109, 40, n - 120)]
        df = pd.DataFrame({
            "timestamp": pd.date_range("2024-01-01", periods=n, freq="h"),
            "open": close, "high": close, "low": close, "close": close, "volume": 1.0})
        never_exits = _strategy(stop_loss_pct=None, entry_rules={"logic": "AND", "conditions": [
            {"left": {"type": "price", "field": "close"}, "operator": ">", "right": {"type": "value", "value": 105}}]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": {"type": "price", "field": "close"}, "operator": ">", "right": {"type": "value", "value": 500}}]})
        metrics, trades = measure(SearchContext(df=df), never_exits, 50, n)
        self.assertEqual(metrics["trades"], 1)
        self.assertLess(metrics["return_pct"], -50)
        self.assertEqual(trades[0]["exit_timestamp"], int(df["timestamp"].iloc[-1].timestamp()))

    def test_short_history_is_refused(self):
        with self.assertRaisesRegex(ValueError, "Veri yetersiz"):
            self._run(_frame(120))

    def test_progress_never_exceeds_the_announced_total(self):
        calls = []
        self._run(_frame(), on_step=lambda: calls.append(1))
        self.assertLessEqual(len(calls), search_steps(9))
        self.assertGreater(len(calls), 9)


if __name__ == "__main__":
    unittest.main()
