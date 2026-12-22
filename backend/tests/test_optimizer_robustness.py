"""Yürüyen pencere testi ve Monte Carlo."""

from __future__ import annotations

import unittest

import numpy as np

from app.optimizer.monte_carlo import MAX_TRADES, simulate
from app.optimizer.parameter_search import SearchContext, build_grid
from app.optimizer.walk_forward import check_size, fold_bounds, run_walk_forward, walk_forward_steps
from tests.test_optimizer_search import _frame, _strategy

RANGES = {"indicator:EMA:10": {"min": 5, "max": 15, "step": 5}}


def _walk(df, **ctx) -> dict:
    strategy = _strategy()
    return run_walk_forward(strategy, build_grid(strategy, RANGES), SearchContext(df=df, min_trades=2, **ctx), folds=4)


class TestWalkForward(unittest.TestCase):
    def test_test_segments_are_contiguous_and_reach_the_end(self):
        bounds = fold_bounds(length=1000, warmup=40, folds=5, train_ratio=0.7)
        self.assertEqual(bounds[0][0], 40)
        self.assertEqual(bounds[-1][2], 1000)
        for (_, _, end), (_, start, _) in zip(bounds, bounds[1:]):
            self.assertEqual(end, start)
        train, test = bounds[0][1] - bounds[0][0], bounds[0][2] - bounds[0][1]
        self.assertAlmostEqual(train / (train + test), 0.7, delta=0.02)

    def test_choice_never_depends_on_its_own_test_segment(self):
        df = _frame()
        first = _walk(df)
        cut = df.index[df["timestamp"] == first["folds"][-1]["test_period"][0]][0]
        tampered = df.copy()
        tampered.loc[cut:, ["open", "high", "low", "close"]] *= np.linspace(1, 4, len(df) - cut)[:, None]
        second = _walk(tampered)
        self.assertEqual([f["values"] for f in first["folds"]], [f["values"] for f in second["folds"]])
        self.assertEqual(first["folds"][:-1], second["folds"][:-1])

    def test_combined_result_is_the_chain_of_the_segments(self):
        result = _walk(_frame())
        chained = 1.0
        for fold in result["folds"]:
            if fold["test"]:
                chained *= 1 + fold["test"]["return_pct"] / 100
        self.assertAlmostEqual(result["combined"]["return_pct"], (chained - 1) * 100, places=6)
        self.assertEqual(result["combined"]["trades"], sum(f["test"]["trades"] for f in result["folds"] if f["test"]))
        self.assertEqual(len(result["equity_curve"]), result["combined"]["trades"] + 1)

    def test_no_eligible_setting_means_staying_in_cash(self):
        strategy = _strategy()
        result = run_walk_forward(
            strategy, build_grid(strategy, RANGES), SearchContext(df=_frame(), min_trades=9999), folds=3)
        self.assertTrue(all(f["values"] is None for f in result["folds"]))
        self.assertEqual(result["combined"]["trades"], 0)
        self.assertIsNone(result["efficiency"])

    def test_limits_and_progress(self):
        for args in ((10, 2), (10, 99), (400, 8)):
            with self.subTest(args), self.assertRaises(ValueError):
                check_size(*args)
        with self.assertRaisesRegex(ValueError, "Veri yetersiz"):
            _walk(_frame(200))
        calls = []
        _walk(_frame(), on_step=lambda: calls.append(1))
        self.assertEqual(len(calls), walk_forward_steps(3, 4))


class TestMonteCarlo(unittest.TestCase):
    def _curve(self, returns) -> list[float]:
        return [10_000.0, *(10_000.0 * np.cumprod(1 + np.asarray(returns)))]

    def test_identical_trades_have_no_spread(self):
        result = simulate(self._curve([0.01] * 20), simulations=100)
        expected = round((1.01**20 - 1) * 100, 2)
        self.assertEqual(set(result["return_pct"].values()), {expected})
        self.assertEqual(result["max_drawdown_pct"]["p95"], 0.0)
        self.assertEqual(result["loss_probability_pct"], 0.0)

    def test_bands_are_ordered_and_repeatable(self):
        curve = self._curve(np.random.default_rng(1).normal(0.004, 0.03, 80))
        result = simulate(curve)
        for key in ("return_pct", "max_drawdown_pct"):
            values = list(result[key].values())
            self.assertEqual(values, sorted(values))
        self.assertEqual(result, simulate(curve))
        probabilities = list(result["drawdown_probability_pct"].values())
        self.assertEqual(probabilities, sorted(probabilities, reverse=True))
        self.assertEqual((result["fan"]["trade"][0], result["fan"]["trade"][-1]), (0, 80))
        self.assertAlmostEqual(result["actual_return_pct"], (curve[-1] / curve[0] - 1) * 100, places=2)

    def test_wiped_out_account_stays_at_zero(self):
        curve = [100.0] * 11 + [0.0]
        result = simulate(curve, simulations=300)
        self.assertGreaterEqual(result["return_pct"]["p5"], -100.0)
        self.assertEqual(result["actual_max_drawdown_pct"], 100.0)

    def test_bad_input(self):
        for curve in ([100.0] * 5, [100.0] * (MAX_TRADES + 2), [100.0] * 10 + [float("nan"), 1.0], [0.0] * 20):
            with self.subTest(len(curve)), self.assertRaises(ValueError):
                simulate(curve)


if __name__ == "__main__":
    unittest.main()
