"""
Dizi modu eşdeğerliği (unittest).

Strateji motoru ve desen taraması artık operandları, koşulları ve grupları
bütün barlar için bir kez diziye çeviriyor ("dizi modu", bkz.
rules/evaluator.py `ARRAY_MODE_KEY`). Bu yalnızca bir hız iyileştirmesidir:
sonuç, eski bar bar yolun sonucuyla BİREBİR aynı olmalıdır — sinyal
zamanları, fiyatlar, kâr/zarar, karşılanan koşul metinleri, hatalar dahil.

Referans olarak eski yol `ARRAY_MODE_ENABLED = False` ile çalıştırılır ve
rastgele üretilmiş kural ağaçlarında (iç içe gruplar, aritmetik ifadeler,
offset, üst zaman dilimi, kesişim, rising/falling, between, pnl, short,
bar_delay, TP/SL) iki yolun çıktısı karşılaştırılır.

Ayrıca çoklu zaman dilimi eşlemesinin vektörel hâli (`multi_tf_index_map`)
bar başına sürümle (`_get_multi_tf_bar_index`) karşılaştırılır: zaman dilimi
bilgisi olan/olmayan, boşluklu, geç başlayan, aylık ve sırasız hedefler.
"""

from __future__ import annotations

import copy
import math
import random
import unittest
from unittest import mock

import numpy as np
import pandas as pd

from app.engines import pattern_engine
from app.rules import evaluator as evaluator_module
from app.rules.engine import RuleEngine
from app.rules.evaluator import _get_multi_tf_bar_index, multi_tf_index_map

INDICATORS = {
    "EMA": [None], "SMA": [None], "RSI": [None], "ATR": [None],
    "MACD": ["MACD", "MACD_signal", "MACD_hist", None],
    "BollingerBands": ["BB_upper", "BB_lower"],
    "Stochastic": ["STOCH_K", "STOCH_D"],
    "ADX": ["ADX", "+DI"],
    "Hammer": [None], "Doji": [None],
}
OPERATORS = [">", "<", ">=", "<=", "==", "!=", "cross_above", "cross_below",
             "between", "rising", "falling"]


def make_frame(n: int, freq: str, seed: int, gaps: bool = False, timeframe: str | None = None,
               start: str = "2021-01-01") -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    ts = pd.date_range(start, periods=n * (2 if gaps else 1), freq=freq)
    if gaps:
        ts = ts[np.sort(rng.choice(len(ts), n, replace=False))]
    close = 100 * np.exp(np.cumsum(rng.normal(0, 0.012, n)))
    open_ = close * np.exp(rng.normal(0, 0.004, n))
    open_ = np.where(rng.random(n) < 0.03, open_ * (1 + rng.normal(0, 0.05, n)), open_)
    high = np.maximum(open_, close) * (1 + np.abs(rng.normal(0, 0.006, n)))
    low = np.minimum(open_, close) * (1 - np.abs(rng.normal(0, 0.006, n)))
    df = pd.DataFrame({
        "timestamp": ts, "open": open_, "high": high, "low": low, "close": close,
        "volume": rng.integers(100, 10000, n).astype(float),
    })
    if timeframe:
        df.attrs["timeframe"] = timeframe
    return df


def resample(df: pd.DataFrame, rule: str, timeframe: str | None) -> pd.DataFrame:
    out = df.set_index("timestamp").resample(rule).agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}
    ).dropna().reset_index()
    if timeframe:
        out.attrs["timeframe"] = timeframe
    return out


def random_operand(rng: random.Random, timeframes: list[str], depth: int = 0) -> dict:
    roll = rng.random()
    if roll < 0.12 and depth < 2:
        operand = {"type": "expr", "op": rng.choice(["+", "-", "*", "/"]),
                   "left": random_operand(rng, timeframes, depth + 1),
                   "right": random_operand(rng, timeframes, depth + 1)}
        if rng.random() < 0.3:
            operand["offset"] = rng.choice([1, 2])
        return operand
    if roll < 0.3:
        operand = {"type": "price", "field": rng.choice(["open", "high", "low", "close", "volume"])}
    elif roll < 0.42:
        return {"type": "value", "value": rng.choice([0, 1, 20, 50, 70, -1, 0.5, "$thr"])}
    elif roll < 0.47:
        return {"type": "pnl"}
    else:
        name = rng.choice(list(INDICATORS))
        operand = {"type": "indicator", "name": name}
        if name not in ("Hammer", "Doji"):
            operand["period"] = rng.choice([5, 9, 14, "$p"])
        field = rng.choice(INDICATORS[name])
        if field:
            operand["field"] = field
    if rng.random() < 0.25:
        operand["offset"] = rng.choice([1, 3, "$off"])
    if timeframes and rng.random() < 0.3:
        operand["timeframe"] = rng.choice(timeframes)
    return operand


def random_group(rng: random.Random, timeframes: list[str], depth: int = 0) -> dict:
    conditions = []
    for _ in range(rng.randint(1, 3)):
        if depth < 2 and rng.random() < 0.2:
            conditions.append(random_group(rng, timeframes, depth + 1))
            continue
        operator = rng.choice(OPERATORS)
        condition = {"left": random_operand(rng, timeframes), "operator": operator}
        if operator in ("rising", "falling"):
            condition["right"] = {"type": "value", "value": rng.choice([1, 2, "$off"])}
        else:
            condition["right"] = random_operand(rng, timeframes)
        if operator == "between":
            condition["right2"] = random_operand(rng, timeframes)
        conditions.append(condition)
    return {"logic": rng.choice(["AND", "OR"]), "conditions": conditions}


def random_strategy(rng: random.Random, timeframes: list[str]) -> dict:
    return {
        "parameters": [
            {"name": "p", "type": "int", "default": rng.choice([10, 14]), "min": 2, "max": 200},
            {"name": "thr", "type": "float", "default": rng.choice([30, 50]), "min": -100, "max": 1000},
            {"name": "off", "type": "int", "default": rng.choice([1, 2]), "min": 0, "max": 10},
        ],
        "entry_rules": random_group(rng, timeframes),
        "exit_rules": random_group(rng, timeframes),
        "timeframe_filters": [random_group(rng, timeframes)] if rng.random() < 0.2 else [],
        "allow_short": rng.random() < 0.4,
        "take_profit_pct": rng.choice([None, 2, 5]),
        "stop_loss_pct": rng.choice([None, 1, 3]),
        "bar_delay": rng.choice([0, 1, 2]),
        "commission_bps": rng.choice([0, 10]),
        "slippage_bps": rng.choice([0, 5]),
    }


def canonical(value):
    """NaN'ları karşılaştırılabilir yapar (NaN != NaN)."""
    if isinstance(value, float) and math.isnan(value):
        return "nan"
    if isinstance(value, dict):
        return {k: canonical(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [canonical(v) for v in value]
    return value


def run(fn, *args, **kwargs):
    try:
        return ("ok", canonical(fn(*args, **kwargs)))
    except Exception as exc:  # hata da çıktının parçası: iki yol aynı hatayı vermeli
        return ("error", type(exc).__name__, str(exc))


def reference(fn, *args, **kwargs):
    with mock.patch.object(evaluator_module, "ARRAY_MODE_ENABLED", False):
        return run(fn, *args, **kwargs)


class TestArrayModeEquivalence(unittest.TestCase):
    STRATEGIES = 12

    def _check_dataset(self, name: str, df: pd.DataFrame, multi_tf: dict, seed: int):
        rng = random.Random(seed)
        timeframes = list(multi_tf)
        checked = 0
        for k in range(self.STRATEGIES):
            strategy = random_strategy(rng, timeframes if k % 3 else [])
            with self.subTest(dataset=name, strategy=k):
                fast = run(RuleEngine.evaluate_range, copy.deepcopy(strategy), df,
                           multi_tf_data=multi_tf)
                slow = reference(RuleEngine.evaluate_range, copy.deepcopy(strategy), df,
                                 multi_tf_data=multi_tf)
                self.assertEqual(fast, slow)

                fast = run(RuleEngine.evaluate_range, copy.deepcopy(strategy), df,
                           start_index=40, end_index=len(df) - 10,
                           params={"p": 20, "allow_short": True}, multi_tf_data=multi_tf)
                slow = reference(RuleEngine.evaluate_range, copy.deepcopy(strategy), df,
                                 start_index=40, end_index=len(df) - 10,
                                 params={"p": 20, "allow_short": True}, multi_tf_data=multi_tf)
                self.assertEqual(fast, slow)

                group = strategy["entry_rules"]
                params = {"p": 14, "thr": 50, "off": 1}
                fast = run(pattern_engine.search, df, copy.deepcopy(group), params=params,
                           multi_tf_data=multi_tf)
                slow = reference(pattern_engine.search, df, copy.deepcopy(group), params=params,
                                 multi_tf_data=multi_tf)
                self.assertEqual(fast, slow)
                checked += 1
        self.assertEqual(checked, self.STRATEGIES)

    def test_intraday_with_higher_timeframes(self):
        main = make_frame(150, "1h", 1, timeframe="1h")
        self._check_dataset(
            "1h", main, {"4h": resample(main, "4h", "4h"), "1d": resample(main, "1D", "1d")}, 11
        )

    def test_gaps_without_timeframe_metadata(self):
        # Zaman dilimi bilgisi yok: süreler yalnızca değerlendirilmiş geçmişten çıkarılır.
        main = make_frame(140, "1h", 2, gaps=True)
        self._check_dataset(
            "gaps", main, {"4h": resample(main, "4h", None), "1d": resample(main, "1D", None)}, 12
        )

    def test_daily_with_weekly_and_monthly(self):
        main = make_frame(180, "1D", 3, timeframe="1d", start="2015-01-01")
        self._check_dataset(
            "1d", main, {"1w": resample(main, "W-MON", "1w"), "1mo": resample(main, "MS", "1mo")}, 13
        )

    def test_hand_written_edge_cases(self):
        main = make_frame(200, "1h", 4, timeframe="1h")
        daily = resample(main, "1D", "1d")
        strategies = [
            # Sıfıra bölme, NaN yayılımı ve iç içe ifade.
            {"entry_rules": {"logic": "AND", "conditions": [{
                "left": {"type": "expr", "op": "/", "left": {"type": "price", "field": "close"},
                         "right": {"type": "expr", "op": "-", "left": {"type": "price", "field": "close"},
                                   "right": {"type": "price", "field": "close"}}},
                "operator": ">", "right": {"type": "value", "value": 0}}]},
             "exit_rules": {"logic": "OR", "conditions": [{
                 "left": {"type": "indicator", "name": "RSI", "period": 14}, "operator": "rising",
                 "right": {"type": "indicator", "name": "ATR", "period": 5}}]}},
            # Bilinmeyen operatör ve geçersiz alan: iki yol aynı hatayı/sonucu vermeli.
            {"entry_rules": {"logic": "AND", "conditions": [{
                "left": {"type": "price", "field": "close"}, "operator": "~~",
                "right": {"type": "value", "value": 1}}]},
             "exit_rules": {"logic": "AND", "conditions": []}},
            {"entry_rules": {"logic": "AND", "conditions": [{
                "left": {"type": "indicator", "name": "MACD", "period": 12, "field": "yok"},
                "operator": ">", "right": {"type": "value", "value": 0}}]},
             "exit_rules": {"logic": "AND", "conditions": []}},
            # Üst dilimde rising: geriye bakış HEDEF eksende uygulanır.
            {"entry_rules": {"logic": "AND", "conditions": [{
                "left": {"type": "price", "field": "close", "timeframe": "1d"}, "operator": "rising",
                "right": {"type": "value", "value": 2}}]},
             "exit_rules": {"logic": "AND", "conditions": [{
                 "left": {"type": "price", "field": "close", "timeframe": "1d", "offset": 1},
                 "operator": "falling", "right": {"type": "value", "value": 1}}]},
             "stop_loss_pct": 2, "take_profit_pct": 4},
            # between ikinci sınırsız ve pnl operandı.
            {"entry_rules": {"logic": "OR", "conditions": [{
                "left": {"type": "price", "field": "close"}, "operator": "between",
                "right": {"type": "value", "value": 0}}, {
                "left": {"type": "price", "field": "close"}, "operator": "cross_above",
                "right": {"type": "indicator", "name": "EMA", "period": 9}}]},
             "exit_rules": {"logic": "AND", "conditions": [{
                 "left": {"type": "pnl"}, "operator": ">", "right": {"type": "value", "value": 1}}]},
             "allow_short": True, "bar_delay": 0},
        ]
        for k, strategy in enumerate(strategies):
            with self.subTest(case=k):
                fast = run(RuleEngine.evaluate_range, copy.deepcopy(strategy), main,
                           multi_tf_data={"1d": daily})
                slow = reference(RuleEngine.evaluate_range, copy.deepcopy(strategy), main,
                                 multi_tf_data={"1d": daily})
                self.assertEqual(fast, slow)


class TestBarSkipEquivalence(unittest.TestCase):
    """`evaluate_range`'in "sinyal çıkamaz" bayraklarıyla kural değerlendirmesini
    atlaması (`RuleEngine._fire_flags`) bar bar yolla birebir aynı olmalı.

    Referans dizi modu kapalı yoldur: orada bayrak yoktur, her bar işlenir.
    Bütün şablonlar TP/SL, short, gecikme ve high/low'da NaN içeren barlarla
    denenir — durum makinesinin her dalı bayraklarla birlikte çalışmalı.
    """

    def test_templates_with_random_execution_settings(self):
        from app.rules.templates import STRATEGY_TEMPLATES
        from tests.test_backtest_golden import synthetic_ohlcv

        rng = random.Random(21)
        df = synthetic_ohlcv(1500, 5)
        nan_rows = rng.sample(range(300, 1500), 15)
        df.loc[nan_rows[:8], "low"] = np.nan
        df.loc[nan_rows[8:], "high"] = np.nan
        for template in STRATEGY_TEMPLATES:
            for trial in range(3):
                strategy = copy.deepcopy(template["strategy"])
                strategy["stop_loss_pct"] = rng.choice([None, 0, 0.5, 2, 5])
                strategy["take_profit_pct"] = rng.choice([None, 0, 1, 3, 8])
                strategy["allow_short"] = rng.choice([False, True])
                strategy["bar_delay"] = rng.choice([0, 1, 2])
                with self.subTest(template=template["key"], trial=trial):
                    fast = run(RuleEngine.evaluate_range, copy.deepcopy(strategy), df)
                    slow = reference(RuleEngine.evaluate_range, copy.deepcopy(strategy), df)
                    self.assertEqual(fast, slow)


class TestMultiTimeframeIndexMap(unittest.TestCase):
    def _assert_same(self, df, target, timeframe):
        expected = [_get_multi_tf_bar_index(df, i, target, None, timeframe) for i in range(len(df))]
        self.assertEqual(multi_tf_index_map(df, target, timeframe).tolist(), expected)

    def test_known_timeframes(self):
        main = make_frame(300, "1h", 5, timeframe="1h")
        for rule, tf in (("4h", "4h"), ("1D", "1d")):
            self._assert_same(main, resample(main, rule, tf), tf)

    def test_monthly(self):
        main = make_frame(400, "1D", 6, timeframe="1d", start="2018-01-01")
        self._assert_same(main, resample(main, "MS", "1mo"), "1mo")

    def test_without_metadata_and_with_gaps(self):
        main = make_frame(300, "1h", 7, gaps=True)
        target = resample(main, "4h", None)
        self._assert_same(main, target, None)
        self._assert_same(main, target, "4h")

    def test_target_starting_late_and_duplicates(self):
        main = make_frame(300, "15min", 8, timeframe="15m")
        target = resample(main, "1h", "1h").iloc[30:].reset_index(drop=True)
        target = pd.concat([target.iloc[:5], target.iloc[4:5], target.iloc[5:]], ignore_index=True)
        self._assert_same(main, target, None)
        self._assert_same(main, target, "1h")

    def test_unsorted_target_falls_back(self):
        main = make_frame(120, "1h", 9, timeframe="1h")
        target = resample(main, "4h", "4h").sample(frac=1, random_state=1).reset_index(drop=True)
        self._assert_same(main, target, "4h")

    def test_empty_and_missing_column(self):
        main = make_frame(10, "1h", 10, timeframe="1h")
        self.assertEqual(multi_tf_index_map(main, main.iloc[0:0], "1d").tolist(), [-1] * 10)
        self.assertEqual(
            multi_tf_index_map(main, main.drop(columns=["timestamp"]), "1d").tolist(), [-1] * 10
        )


if __name__ == "__main__":
    unittest.main()
