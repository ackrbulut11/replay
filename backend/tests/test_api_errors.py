"""
Standart API hata gövdesi (app/core/errors.py) ve tekli testin kapsama uyarıları.

Arayüz hata kaynağını, yeniden denenebilirliği ve "boş sonuç mu hata mı"
ayrımını bu gövdeden okur (frontend/src/utils/errors.ts ``toAppError``).
Kodlar sabit bir sözleşmedir: değişirse arayüzdeki eşleştirme bozulur.
"""

from __future__ import annotations

import unittest
from datetime import datetime
from unittest import mock

import numpy as np
import pandas as pd
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.api.routes import strategy as strategy_routes
from app.auth.dependencies import get_current_user
from app.core.errors import AppHTTPException, app_http_exception_handler
from app.core.security import RateLimiter
from app.database.models import Strategy, StrategyEvaluation, User
from app.database.postgres import SessionLocal
from app.engines.strategy_engine import MultiTimeframeDataError
from app.rules.strategy_models import EvaluateRequest, StrategyCreateRequest
from main import app

TEST_PREFIX = "api-errors-"


def _frame(n: int = 300, start: str = "2024-01-01") -> pd.DataFrame:
    rng = np.random.default_rng(3)
    close = 100 + np.cumsum(rng.normal(0, 1, n))
    return pd.DataFrame(
        {
            "timestamp": pd.date_range(start, periods=n, freq="D"),
            "open": close,
            "high": close + 1,
            "low": close - 1,
            "close": close,
            "volume": rng.uniform(100, 1000, n),
        }
    )


class TestErrorBody(unittest.TestCase):
    def setUp(self) -> None:
        mini = FastAPI()
        mini.add_exception_handler(AppHTTPException, app_http_exception_handler)

        @mini.get("/app-error")
        def app_error():
            raise AppHTTPException(
                404, "Veri yok", code="data_range_empty", source="data", retryable=False,
                headers={"X-Test": "1"},
            )

        @mini.get("/plain-error")
        def plain_error():
            raise HTTPException(status_code=400, detail="Düz hata")

        self.client = TestClient(mini)

    def test_app_error_has_standard_body_and_keeps_detail(self):
        r = self.client.get("/app-error")
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.headers.get("X-Test"), "1")
        self.assertEqual(
            r.json(),
            {"detail": "Veri yok", "code": "data_range_empty", "message": "Veri yok",
             "source": "data", "retryable": False},
        )

    def test_plain_http_exception_is_unchanged(self):
        r = self.client.get("/plain-error")
        self.assertEqual(r.json(), {"detail": "Düz hata"})

    def test_app_error_is_still_an_http_exception(self):
        """Mevcut `except HTTPException` blokları ve testleri bozulmamalı."""
        self.assertTrue(issubclass(AppHTTPException, HTTPException))


class TestRateLimitBody(unittest.TestCase):
    def test_rate_limit_carries_code_and_retry_after(self):
        limiter = RateLimiter(max_requests=1, window_seconds=60, time_fn=lambda: 0.0)
        limiter.check("k")
        with self.assertRaises(AppHTTPException) as ctx:
            limiter.check("k")
        exc = ctx.exception
        self.assertEqual(exc.status_code, 429)
        self.assertEqual((exc.code, exc.source, exc.retryable), ("rate_limited", "server", True))
        self.assertIn("Retry-After", exc.headers)


class TestCoverageWarnings(unittest.TestCase):
    def req(self, **kw) -> EvaluateRequest:
        return EvaluateRequest(symbol="X", provider="binance", timeframe="1d", **kw)

    def test_fewer_bars_than_requested(self):
        w = strategy_routes._coverage_warnings(_frame(200), self.req(limit_bars=1000), 1000, datetime(2020, 1, 1))
        self.assertEqual([x["code"] for x in w], ["fewer_bars"])
        self.assertEqual((w[0]["requested"], w[0]["actual"]), (1000, 200))

    def test_fewer_bars_message_uses_turkish_thousands_separator(self):
        w = strategy_routes._coverage_warnings(_frame(1018), self.req(limit_bars=10000), 10000, datetime(2020, 1, 1))
        self.assertIn("10.000", w[0]["message"])
        self.assertIn("1.018", w[0]["message"])
        self.assertNotIn("10,000", w[0]["message"])

    def test_enough_bars_no_warning(self):
        self.assertEqual(
            strategy_routes._coverage_warnings(_frame(300), self.req(limit_bars=300), 300, datetime(2020, 1, 1)), [],
        )

    def test_unlimited_has_no_bar_count_warning(self):
        self.assertEqual(
            strategy_routes._coverage_warnings(_frame(10), self.req(limit_bars=0), 0, datetime(2010, 1, 1)), [],
        )

    def test_history_starts_after_requested_start(self):
        df = _frame(100, start="2024-03-01")
        w = strategy_routes._coverage_warnings(df, self.req(start="2023-01-01"), 1000, datetime(2023, 1, 1))
        self.assertEqual([x["code"] for x in w], ["history_starts_later"])
        self.assertEqual(w[0]["actual"], "2024-03-01")

    def test_weekend_gap_is_tolerated(self):
        # İstenen başlangıç cumartesi, veri pazartesi başlıyor: uyarı yok.
        df = _frame(100, start="2024-01-08")
        w = strategy_routes._coverage_warnings(df, self.req(start="2024-01-06"), 1000, datetime(2024, 1, 6))
        self.assertEqual(w, [])

    def test_empty_frame(self):
        self.assertEqual(
            strategy_routes._coverage_warnings(_frame(0), self.req(), 1000, datetime(2024, 1, 1)), [],
        )


def _payload(name: str) -> StrategyCreateRequest:
    cond = {
        "left": {"type": "indicator", "name": "EMA", "period": 5},
        "operator": ">",
        "right": {"type": "indicator", "name": "EMA", "period": 20},
    }
    return StrategyCreateRequest(
        name=name, description="", parameters=[],
        entry_rules={"logic": "AND", "conditions": [cond]},
        exit_rules={"logic": "AND", "conditions": [{**cond, "operator": "<"}]},
        timeframe_filters=[],
    )


class TestEvaluateEndpointErrors(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.db = SessionLocal()
        cls.user = User(id=f"{TEST_PREFIX}user", email=f"{TEST_PREFIX}user@example.com", name="U")
        cls.db.add(cls.user)
        cls.db.commit()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls) -> None:
        app.dependency_overrides.pop(get_current_user, None)
        cls.db.query(StrategyEvaluation).filter(StrategyEvaluation.user_id == cls.user.id).delete(synchronize_session=False)
        cls.db.query(Strategy).filter(Strategy.user_id == cls.user.id).delete(synchronize_session=False)
        cls.db.query(User).filter(User.id == cls.user.id).delete(synchronize_session=False)
        cls.db.commit()
        cls.db.close()

    def setUp(self) -> None:
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.strategy = strategy_routes._repo.create_strategy(
            self.db, _payload(f"{TEST_PREFIX}{self._testMethodName}"), user_id=self.user.id
        )
        self.load = mock.patch.object(strategy_routes._loader, "load_data")
        self.load_mock = self.load.start()
        self.addCleanup(self.load.stop)
        limiter = mock.patch.object(strategy_routes._evaluate_rate_limiter, "check", lambda *_: None)
        limiter.start()
        self.addCleanup(limiter.stop)

    def post(self, **overrides):
        body = {"symbol": "BTCUSDT", "provider": "binance", "timeframe": "1d", "limit_bars": 300, **overrides}
        return self.client.post(f"/api/strategy/{self.strategy['id']}/evaluate", json=body)

    def assert_error(self, r, status, code, source, retryable):
        self.assertEqual(r.status_code, status, r.text)
        body = r.json()
        self.assertEqual((body["code"], body["source"], body["retryable"]), (code, source, retryable))
        self.assertEqual(body["detail"], body["message"])

    def test_empty_range_is_data_range_empty(self):
        self.load_mock.return_value = _frame(0)
        self.assert_error(self.post(), 404, "data_range_empty", "data", False)

    def test_provider_failure_is_retryable_data_error(self):
        self.load_mock.side_effect = RuntimeError("bağlantı koptu")
        self.assert_error(self.post(), 502, "provider_unavailable", "data", True)

    def test_invalid_date_is_strategy_error(self):
        self.assert_error(self.post(start="01-01-2024"), 400, "invalid_date", "strategy", False)

    def test_multi_tf_failure(self):
        self.load_mock.return_value = _frame(300)
        with mock.patch.object(
            strategy_routes._engine, "load_multi_tf_data", side_effect=MultiTimeframeDataError("1w yok"),
        ):
            self.assert_error(self.post(), 502, "multi_tf_unavailable", "data", True)

    def test_engine_crash_is_retryable_server_error(self):
        self.load_mock.return_value = _frame(300)
        with mock.patch.object(strategy_routes._engine, "evaluate", side_effect=RuntimeError("boom")):
            self.assert_error(self.post(), 500, "evaluation_failed", "server", True)

    def test_success_carries_fewer_bars_warning_also_from_cache(self):
        self.load_mock.side_effect = lambda **_: _frame(120)
        first = self.post(limit_bars=500)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual([w["code"] for w in first.json()["warnings"]], ["fewer_bars"])

        # Önbellekten dönen sonuç da aynı uyarıyı taşımalı (uyarı veriden türetilir).
        second = self.post(limit_bars=500).json()
        self.assertTrue(second["from_cache"])
        self.assertEqual([w["code"] for w in second["warnings"]], ["fewer_bars"])

    def test_warnings_are_stored_in_evaluation_history(self):
        """Geçmişten açılan sonuç da uyarıyı taşımalı (yenileme sonrası geri yükleme)."""
        self.load_mock.side_effect = lambda **_: _frame(120)
        self.assertEqual(self.post(limit_bars=500).status_code, 200)
        history = self.client.get("/api/strategy/evaluations").json()["evaluations"]
        item = next(h for h in history if h["strategy_id"] == self.strategy["id"])
        self.assertEqual([w["code"] for w in item["result"]["warnings"]], ["fewer_bars"])

    def test_start_with_bar_limit_does_not_claim_short_history(self):
        """Başlangıç + son N mum: kırpma yüzünden geç başlayan ilk mum uyarı değildir."""
        self.load_mock.side_effect = lambda **_: _frame(400, start="2024-01-01")
        r = self.post(start="2024-01-01", limit_bars=300)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["warnings"], [])
        self.assertEqual(r.json()["total_bars"], 300)

    def test_full_coverage_has_no_warnings(self):
        self.load_mock.side_effect = lambda **_: _frame(400)
        r = self.post(limit_bars=300)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["warnings"], [])


if __name__ == "__main__":
    unittest.main()
