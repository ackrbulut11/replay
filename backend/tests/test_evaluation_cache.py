"""
Tekli test sonucunun yeniden kullanımı (bkz. app/engines/evaluation_cache.py).

İki katman test edilir:
  1. Parmak izi: sonucu belirleyen her girdi izi değiştirmeli, sonucu
     etkilemeyen şeyler (sözlük sırası, yardımcı sütunlar) değiştirmemeli.
  2. Uç (`POST /api/strategy/{id}/evaluate`): aynı test ikinci kez motor
     ÇALIŞMADAN aynı sonucu döndürmeli; herhangi bir girdi değişince yeniden
     hesaplanmalı; başka kullanıcının kaydı asla kullanılmamalı.
"""

from __future__ import annotations

import os
import unittest
from unittest import mock

import numpy as np
import pandas as pd
from fastapi.testclient import TestClient

from app.api.routes import strategy as strategy_routes
from app.auth.dependencies import get_current_user
from app.database.models import Strategy, StrategyEvaluation, User
from app.database.postgres import SessionLocal
from app.engines import evaluation_cache
from app.engines.evaluation_cache import compute_evaluation_fingerprint, frame_digest
from app.rules.strategy_models import StrategyCreateRequest
from main import app

TEST_PREFIX = "eval-cache-"


def _frame(n: int = 300, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 + np.cumsum(rng.normal(0, 1, n))
    return pd.DataFrame(
        {
            "timestamp": pd.date_range("2024-01-01", periods=n, freq="D"),
            "open": close + rng.normal(0, 0.3, n),
            "high": close + 1.5,
            "low": close - 1.5,
            "close": close,
            "volume": rng.uniform(100, 1000, n),
        }
    )


STRATEGY = {
    "id": "s-1",
    "name": "EMA kesişimi",
    "entry_rules": {"logic": "AND", "conditions": [{"left": {"type": "price", "field": "close"}, "operator": ">", "right": {"type": "value", "value": 1}}]},
    "exit_rules": {"logic": "AND", "conditions": []},
    "parameters": [],
    "take_profit_pct": None,
}
REQUEST = {"symbol": "BTCUSDT", "provider": "binance", "timeframe": "1d", "limit_bars": 1000}


class TestFrameDigest(unittest.TestCase):
    def test_same_content_same_digest(self):
        self.assertEqual(frame_digest(_frame()), frame_digest(_frame()))

    def test_last_bar_price_change_changes_digest(self):
        """Oluşmakta olan mumun fiyatı değişince sonuç da değişebilir."""
        a, b = _frame(), _frame()
        b.loc[b.index[-1], "close"] += 0.01
        self.assertNotEqual(frame_digest(a), frame_digest(b))

    def test_middle_bar_revision_changes_digest(self):
        """Geçmişe dönük düzeltme (bölünme ayarlaması) ilk/son mumu değiştirmez."""
        a, b = _frame(), _frame()
        b.loc[150, "open"] *= 0.5
        self.assertNotEqual(frame_digest(a), frame_digest(b))

    def test_volume_change_changes_digest(self):
        a, b = _frame(), _frame()
        b.loc[10, "volume"] += 1
        self.assertNotEqual(frame_digest(a), frame_digest(b))

    def test_extra_columns_and_index_are_ignored(self):
        a = _frame()
        b = _frame()
        b["yardimci"] = 42
        b.index = b.index + 1000
        self.assertEqual(frame_digest(a), frame_digest(b))

    def test_row_order_matters(self):
        a = _frame()
        b = a.iloc[::-1].reset_index(drop=True)
        self.assertNotEqual(frame_digest(a), frame_digest(b))

    def test_length_matters(self):
        self.assertNotEqual(frame_digest(_frame(300)), frame_digest(_frame(300).head(299)))

    def test_none_and_empty(self):
        self.assertEqual(frame_digest(None), "none")
        self.assertEqual(frame_digest(_frame().iloc[0:0]), "empty")


class TestFingerprint(unittest.TestCase):
    def fp(self, strategy=None, request=None, df=None, multi=None):
        return compute_evaluation_fingerprint(
            strategy if strategy is not None else STRATEGY,
            request if request is not None else REQUEST,
            df if df is not None else _frame(),
            multi,
        )

    def test_deterministic_and_hex(self):
        self.assertEqual(self.fp(), self.fp())
        self.assertRegex(self.fp(), r"^[0-9a-f]{64}$")

    def test_dict_key_order_does_not_matter(self):
        reordered = dict(reversed(list(STRATEGY.items())))
        self.assertEqual(self.fp(), self.fp(strategy=reordered))

    def test_strategy_rule_change(self):
        changed = {**STRATEGY, "take_profit_pct": 5.0}
        self.assertNotEqual(self.fp(), self.fp(strategy=changed))
        nested = {
            **STRATEGY,
            "entry_rules": {"logic": "AND", "conditions": [{**STRATEGY["entry_rules"]["conditions"][0], "operator": "<"}]},
        }
        self.assertNotEqual(self.fp(), self.fp(strategy=nested))

    def test_strategy_name_change(self):
        """Ad sonuca (strategy_name) girdiği için iz de değişmeli."""
        self.assertNotEqual(self.fp(), self.fp(strategy={**STRATEGY, "name": "Yeni ad"}))

    def test_request_changes(self):
        base = self.fp()
        for change in (
            {"limit_bars": 500},
            {"allow_short": True},
            {"param_overrides": {"fast": 9}},
            {"starting_balance": 5000},
            {"sizing": {"mode": "fixed", "value": 100}},
            {"start": "2024-01-01"},
            {"end": "2024-06-01"},
        ):
            with self.subTest(change=change):
                self.assertNotEqual(base, self.fp(request={**REQUEST, **change}))

    def test_data_change(self):
        df = _frame()
        df.loc[df.index[-1], "close"] += 1
        self.assertNotEqual(self.fp(), self.fp(df=df))

    def test_multi_timeframe_data_change(self):
        weekly = _frame(60, seed=1)
        base = self.fp(multi={"1w": weekly})
        self.assertNotEqual(self.fp(), base)
        changed = weekly.copy()
        changed.loc[changed.index[-1], "close"] += 1
        self.assertNotEqual(base, self.fp(multi={"1w": changed}))
        # Sözlük sırası önemsiz.
        two = {"1w": weekly, "4h": _frame(80, seed=2)}
        self.assertEqual(self.fp(multi=two), self.fp(multi=dict(reversed(list(two.items())))))

    def test_engine_version_invalidates(self):
        base = self.fp()
        with mock.patch.object(evaluation_cache, "EVALUATION_CACHE_VERSION", evaluation_cache.EVALUATION_CACHE_VERSION + 1):
            self.assertNotEqual(base, self.fp())

    def test_deploy_commit_invalidates(self):
        base = self.fp()
        with mock.patch.dict(os.environ, {"RENDER_GIT_COMMIT": "abc123"}):
            self.assertNotEqual(base, self.fp())

    def test_non_json_values_are_tolerated(self):
        from datetime import datetime

        strategy = {**STRATEGY, "updated_at": datetime(2026, 1, 1)}
        self.assertRegex(self.fp(strategy=strategy), r"^[0-9a-f]{64}$")


def _payload(name: str, threshold: float = 1.0) -> StrategyCreateRequest:
    return StrategyCreateRequest(
        name=name,
        description="",
        parameters=[],
        entry_rules={
            "logic": "AND",
            "conditions": [
                {
                    "left": {"type": "indicator", "name": "EMA", "period": 5},
                    "operator": ">",
                    "right": {"type": "indicator", "name": "EMA", "period": 20},
                }
            ],
        },
        exit_rules={
            "logic": "AND",
            "conditions": [
                {
                    "left": {"type": "indicator", "name": "EMA", "period": 5},
                    "operator": "<",
                    "right": {"type": "indicator", "name": "EMA", "period": 20},
                }
            ],
        },
        timeframe_filters=[],
        take_profit_pct=None if threshold == 1.0 else threshold,
    )


class TestEvaluateEndpointCache(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.db = SessionLocal()
        cls.alice = User(id=f"{TEST_PREFIX}alice", email=f"{TEST_PREFIX}alice@example.com", name="Alice")
        cls.bob = User(id=f"{TEST_PREFIX}bob", email=f"{TEST_PREFIX}bob@example.com", name="Bob")
        cls.db.add_all([cls.alice, cls.bob])
        cls.db.commit()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls) -> None:
        app.dependency_overrides.pop(get_current_user, None)
        ids = [cls.alice.id, cls.bob.id]
        cls.db.query(StrategyEvaluation).filter(StrategyEvaluation.user_id.in_(ids)).delete(synchronize_session=False)
        cls.db.query(Strategy).filter(Strategy.user_id.in_(ids)).delete(synchronize_session=False)
        cls.db.query(User).filter(User.id.in_(ids)).delete(synchronize_session=False)
        cls.db.commit()
        cls.db.close()

    def setUp(self) -> None:
        self.data = _frame(400)
        self.as_user(self.alice)
        self.strategy = strategy_routes._engine.create_strategy(
            self.db, _payload(f"{TEST_PREFIX}{self._testMethodName}"), user_id=self.alice.id
        )
        patches = [
            mock.patch.object(strategy_routes._loader, "load_data", side_effect=lambda **_: self.data.copy()),
            mock.patch.object(strategy_routes._evaluate_rate_limiter, "check", lambda *_: None),
            mock.patch.object(strategy_routes._engine, "evaluate", wraps=strategy_routes._engine.evaluate),
        ]
        mocks = [p.start() for p in patches]
        self.evaluate_spy = mocks[2]
        for p in patches:
            self.addCleanup(p.stop)

    def as_user(self, user: User) -> None:
        app.dependency_overrides[get_current_user] = lambda: user

    def run_eval(self, strategy_id: str | None = None, **overrides):
        body = {"symbol": "BTCUSDT", "provider": "binance", "timeframe": "1d", "limit_bars": 300, **overrides}
        response = self.client.post(f"/api/strategy/{strategy_id or self.strategy['id']}/evaluate", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_identical_rerun_is_served_without_running_engine(self):
        first = self.run_eval()
        self.assertFalse(first["from_cache"])
        self.assertEqual(self.evaluate_spy.call_count, 1)
        self.assertGreater(first["total_trades"], 0, "test verisi en az bir işlem üretmeli")

        second = self.run_eval()
        self.assertTrue(second["from_cache"])
        self.assertEqual(self.evaluate_spy.call_count, 1, "motor ikinci kez çalışmamalı")

        first.pop("from_cache")
        second.pop("from_cache")
        self.assertEqual(first, second, "önbellekten dönen sonuç birebir aynı olmalı")

    def test_cached_rerun_moves_to_top_of_history_once(self):
        self.run_eval()
        self.run_eval()
        rows = (
            self.db.query(StrategyEvaluation)
            .filter(StrategyEvaluation.strategy_id == self.strategy["id"])
            .all()
        )
        self.assertEqual(len(rows), 1, "aynı kombinasyon için tek kayıt kalmalı")
        self.assertRegex(rows[0].fingerprint, r"^[0-9a-f]{64}$")

    def test_symbol_case_does_not_prevent_reuse(self):
        self.run_eval(symbol="btcusdt")
        again = self.run_eval(symbol="btcusdt")
        self.assertTrue(again["from_cache"])

    def test_forming_bar_change_recomputes(self):
        self.run_eval()
        self.data.loc[self.data.index[-1], "close"] += 3
        again = self.run_eval()
        self.assertFalse(again["from_cache"])
        self.assertEqual(self.evaluate_spy.call_count, 2)
        # Yeni iz yazıldı: aynı veriyle bir sonraki çalıştırma yine önbellekten.
        self.assertTrue(self.run_eval()["from_cache"])

    def test_historical_revision_recomputes(self):
        self.run_eval()
        self.data.loc[200, ["open", "high", "low", "close"]] *= 0.5
        self.assertFalse(self.run_eval()["from_cache"])

    def test_new_bar_recomputes(self):
        self.run_eval()
        last = self.data.iloc[-1].copy()
        last["timestamp"] = last["timestamp"] + pd.Timedelta(days=1)
        self.data = pd.concat([self.data, last.to_frame().T], ignore_index=True).astype(self.data.dtypes)
        self.assertFalse(self.run_eval()["from_cache"])

    def test_request_change_recomputes(self):
        self.run_eval()
        for change in ({"limit_bars": 250}, {"allow_short": True}, {"starting_balance": 2500}):
            with self.subTest(change=change):
                self.assertFalse(self.run_eval(**change)["from_cache"])

    def test_strategy_edit_recomputes(self):
        self.run_eval()
        response = self.client.put(
            f"/api/strategy/{self.strategy['id']}", json={"take_profit_pct": 4.0}
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(self.run_eval()["from_cache"])

    def test_deleted_history_recomputes(self):
        self.run_eval()
        self.db.query(StrategyEvaluation).filter(
            StrategyEvaluation.strategy_id == self.strategy["id"]
        ).delete(synchronize_session=False)
        self.db.commit()
        self.assertFalse(self.run_eval()["from_cache"])

    def test_legacy_row_without_fingerprint_recomputes(self):
        first = self.run_eval()
        self.db.query(StrategyEvaluation).filter(
            StrategyEvaluation.strategy_id == self.strategy["id"]
        ).update({"fingerprint": None}, synchronize_session=False)
        self.db.commit()
        self.assertFalse(self.run_eval()["from_cache"])
        self.assertEqual(first["total_trades"], self.run_eval()["total_trades"])

    def test_other_users_result_is_never_reused(self):
        self.run_eval()
        row = (
            self.db.query(StrategyEvaluation)
            .filter(StrategyEvaluation.strategy_id == self.strategy["id"])
            .one()
        )
        # Bob, Alice'in izini bilse bile kaydını alamaz.
        self.assertIsNone(
            strategy_routes._engine.find_reusable_evaluation(
                self.db, self.bob.id, self.strategy["id"], "binance", "BTCUSDT", "1d", row.fingerprint
            )
        )
        # Bob, Alice'in stratejisini değerlendiremez (404 — varlık sızmaz).
        self.as_user(self.bob)
        response = self.client.post(
            f"/api/strategy/{self.strategy['id']}/evaluate",
            json={"symbol": "BTCUSDT", "provider": "binance", "timeframe": "1d", "limit_bars": 300},
        )
        self.assertEqual(response.status_code, 404)

    def test_identical_strategy_of_other_user_is_computed_separately(self):
        self.run_eval()
        self.as_user(self.bob)
        bob_strategy = strategy_routes._engine.create_strategy(
            self.db, _payload(f"{TEST_PREFIX}{self._testMethodName}"), user_id=self.bob.id
        )
        result = self.run_eval(strategy_id=bob_strategy["id"])
        self.assertFalse(result["from_cache"])

    def test_fingerprint_failure_falls_back_to_normal_evaluation(self):
        with mock.patch.object(strategy_routes, "compute_evaluation_fingerprint", side_effect=RuntimeError("boom")):
            first = self.run_eval()
            second = self.run_eval()
        self.assertFalse(first["from_cache"])
        self.assertFalse(second["from_cache"])
        self.assertEqual(self.evaluate_spy.call_count, 2)

    def test_lookup_failure_falls_back_to_normal_evaluation(self):
        self.run_eval()
        with mock.patch.object(
            strategy_routes._engine, "find_reusable_evaluation", side_effect=RuntimeError("db down")
        ):
            self.assertFalse(self.run_eval()["from_cache"])


if __name__ == "__main__":
    unittest.main()
