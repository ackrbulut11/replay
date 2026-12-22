"""
Toplu tarama iptali: ``POST /strategy/{id}/scans/{scan_id}/cancel``.

Arka plan işi bir sonraki sembolden önce iptali görüp durmalı, o ana kadarki
sonuçlar korunmalı, durum ``cancelled`` kalmalı (``done``a çevrilmemeli) ve
uç idempotent olmalı.
"""

from __future__ import annotations

import unittest
from datetime import datetime
from unittest import mock

from fastapi.testclient import TestClient

from app.api.routes import strategy as strategy_routes
from app.auth.dependencies import get_current_user
from app.database.models import Strategy, StrategyScan, User
from app.database.postgres import SessionLocal
from main import app
from tests.test_api_errors import _payload

PREFIX = "scan-cancel-"


class TestScanCancel(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = SessionLocal()
        cls.user = User(id=f"{PREFIX}user", email=f"{PREFIX}u@example.com", name="U")
        cls.other = User(id=f"{PREFIX}other", email=f"{PREFIX}o@example.com", name="O")
        cls.db.add_all([cls.user, cls.other])
        cls.db.commit()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls):
        app.dependency_overrides.pop(get_current_user, None)
        for model in (StrategyScan, Strategy):
            cls.db.query(model).filter(model.user_id.in_([cls.user.id, cls.other.id])).delete(synchronize_session=False)
        cls.db.query(User).filter(User.id.in_([cls.user.id, cls.other.id])).delete(synchronize_session=False)
        cls.db.commit()
        cls.db.close()

    def setUp(self):
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.strategy = strategy_routes._repo.create_strategy(
            self.db, _payload(f"{PREFIX}{self._testMethodName}"), user_id=self.user.id
        )
        self.scan = strategy_routes._scanner.create_running_scan(
            self.db, strategy_id=self.strategy["id"], strategy_name="s", provider="binance",
            timeframe="1d", total_symbols=3, user_id=self.user.id,
        )

    def url(self, suffix: str) -> str:
        return f"/api/strategy/{self.strategy['id']}/scans/{self.scan['scan_id']}/{suffix}"

    def test_cancel_running_scan_is_idempotent(self):
        r1 = self.client.post(self.url("cancel"))
        self.assertEqual(r1.status_code, 200, r1.text)
        self.assertEqual(r1.json()["status"], "cancelled")
        r2 = self.client.post(self.url("cancel"))
        self.assertEqual(r2.json()["status"], "cancelled")
        self.assertEqual(self.client.get(self.url("status")).json()["status"], "cancelled")

    def test_cancel_finished_scan_changes_nothing(self):
        strategy_routes._scanner.finish_scan(self.db, self.scan["scan_id"])
        self.assertEqual(self.client.post(self.url("cancel")).json()["status"], "done")

    def test_fast_scan_merges_writes_but_loses_nothing(self):
        """Saniyede onlarca sembol geçerken her sembolde bütün liste yeniden yazılmaz."""
        symbols = [f"S{i}" for i in range(25)]
        real_write = strategy_routes._scanner.write_scan_progress
        with mock.patch.object(
            strategy_routes._engine, "evaluate_symbol",
            side_effect=lambda **kw: {"symbol": kw["symbol"], "total_trades": 1, "error": None},
        ), mock.patch.object(strategy_routes, "SCAN_WRITE_INTERVAL_SECONDS", 60), mock.patch.object(
            strategy_routes._scanner, "write_scan_progress", side_effect=real_write
        ) as write:
            strategy_routes._run_batch_scan_job(
                scan_id=self.scan["scan_id"], strategy=self.strategy, symbols=symbols,
                provider="binance", timeframe="1d", start_dt=datetime(2024, 1, 1), end_dt=datetime(2024, 6, 1),
                limit_bars=100, param_overrides=None, allow_short=None, starting_balance=10000.0,
                sizing=None, max_concurrent_positions=5,
            )
        self.assertEqual(write.call_count, 2)  # ilk sembol + kapanış
        status = self.client.get(self.url("status")).json()
        self.assertEqual(status["status"], "done")
        self.assertEqual(status["scanned_count"], 25)
        self.assertEqual([r["symbol"] for r in status["results"]], symbols)

    def test_other_user_gets_404(self):
        app.dependency_overrides[get_current_user] = lambda: self.other
        r = self.client.post(self.url("cancel"))
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["code"], "not_found")

    def test_job_stops_after_cancel_and_keeps_partial_results(self):
        calls = []

        def fake_eval(**kw):
            calls.append(kw["symbol"])
            if len(calls) == 1:
                # Kullanıcı ilk sembol taranırken "Durdur"a bastı.
                other = SessionLocal()
                strategy_routes._scanner.cancel_scan(other, self.strategy["id"], self.scan["scan_id"], self.user.id)
                other.close()
            return {"symbol": kw["symbol"], "total_trades": 1, "error": None}

        with mock.patch.object(strategy_routes._engine, "evaluate_symbol", side_effect=fake_eval):
            strategy_routes._run_batch_scan_job(
                scan_id=self.scan["scan_id"], strategy=self.strategy, symbols=["A", "B", "C"],
                provider="binance", timeframe="1d", start_dt=datetime(2024, 1, 1), end_dt=datetime(2024, 6, 1),
                limit_bars=100, param_overrides=None, allow_short=None, starting_balance=10000.0,
                sizing=None, max_concurrent_positions=5,
            )
        self.assertEqual(calls, ["A"])
        status = self.client.get(self.url("status")).json()
        self.assertEqual(status["status"], "cancelled")
        self.assertEqual([r["symbol"] for r in status["results"]], ["A"])


if __name__ == "__main__":
    unittest.main()
