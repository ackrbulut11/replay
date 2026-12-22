"""Optimizasyon uçları ve arka plan işleri."""

from __future__ import annotations

import threading
import time
import unittest
from unittest import mock

from fastapi.testclient import TestClient

from app.api.routes import optimizer as optimizer_routes
from app.api.routes import strategy as strategy_routes
from app.auth.dependencies import get_current_user
from app.database.models import Strategy, User
from app.database.postgres import SessionLocal
from app.optimizer.jobs import JOB_TTL_SECONDS, JobLimitError, JobRegistry
from app.rules.strategy_models import StrategyCreateRequest
from main import app
from tests.test_optimizer_search import _frame, _strategy

PREFIX = "optimizer-api-"
RANGES = {"indicator:EMA:10": {"min": 5, "max": 15, "step": 5}}


def _wait(condition, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("süre doldu")
        time.sleep(0.01)


class TestJobRegistry(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.registry = JobRegistry(time_fn=lambda: self.now)

    def test_one_active_job_per_user_and_cancel(self):
        started = threading.Event()

        def endless(step):
            started.set()
            while True:
                step()

        job = self.registry.start("a", 10, {}, endless)
        self.assertTrue(started.wait(5))
        with self.assertRaises(JobLimitError):
            self.registry.start("a", 1, {}, lambda step: {})
        waiting = self.registry.start("b", 1, {}, lambda step: {"ok": True})
        self.assertEqual(waiting.status, "queued")  # tek hesap yuvası dolu

        job.cancel.set()
        _wait(lambda: waiting.status == "completed")
        self.assertEqual((job.status, job.result, waiting.result), ("cancelled", None, {"ok": True}))

    def test_errors_are_reported_safely(self):
        def fail(exc):
            def run(step):
                raise exc
            return run

        known = self.registry.start("a", 1, {}, fail(ValueError("Veri yetersiz")))
        _wait(lambda: known.finished_at is not None and known.status == "failed")
        self.assertEqual(known.error, "Veri yetersiz")
        with self.assertLogs("app.optimizer.jobs", level="ERROR"):
            hidden = self.registry.start("a", 1, {}, fail(KeyError("gizli ayrıntı")))
            _wait(lambda: hidden.status == "failed")
        self.assertNotIn("gizli", hidden.error)

    def test_ownership_and_expiry(self):
        job = self.registry.start("a", 1, {}, lambda step: {})
        _wait(lambda: job.status == "completed")
        self.assertIsNone(self.registry.get(job.id, "b"))
        self.assertIs(self.registry.get(job.id, "a"), job)
        self.now = JOB_TTL_SECONDS + 1
        self.assertIsNone(self.registry.get(job.id, "a"))


class TestOptimizerApi(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.db = SessionLocal()
        cls.alice = User(id=f"{PREFIX}alice", email=f"{PREFIX}alice@example.com", name="Alice")
        cls.bob = User(id=f"{PREFIX}bob", email=f"{PREFIX}bob@example.com", name="Bob")
        cls.db.add_all([cls.alice, cls.bob])
        cls.db.commit()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls) -> None:
        app.dependency_overrides.pop(get_current_user, None)
        ids = [cls.alice.id, cls.bob.id]
        cls.db.query(Strategy).filter(Strategy.user_id.in_(ids)).delete(synchronize_session=False)
        cls.db.query(User).filter(User.id.in_(ids)).delete(synchronize_session=False)
        cls.db.commit()
        cls.db.close()

    def setUp(self) -> None:
        self.as_user(self.alice)
        self.strategy = strategy_routes._repo.create_strategy(
            self.db, StrategyCreateRequest(name="EMA", **_strategy()), user_id=self.alice.id)
        data = _frame()
        for patch in (
            mock.patch.object(strategy_routes._loader, "load_data", side_effect=lambda **_: data.copy()),
            mock.patch.object(optimizer_routes._run_rate_limiter, "check", lambda *_: None),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def as_user(self, user: User) -> None:
        app.dependency_overrides[get_current_user] = lambda: user

    def url(self, action: str) -> str:
        return f"/api/optimizer/{self.strategy['id']}/{action}"

    def start(self, **overrides):
        body = {"symbol": "BTCUSDT", "provider": "binance", "timeframe": "1h", "limit_bars": 1200,
                "min_trades": 2, "ranges": RANGES, **overrides}
        return self.client.post(self.url("run"), json=body)

    def finish(self, response) -> dict:
        self.assertEqual(response.status_code, 202, response.text)
        path = f"/api/optimizer/jobs/{response.json()['job_id']}"
        _wait(lambda: self.client.get(path).json()["status"] not in ("queued", "running"))
        return self.client.get(path).json()

    def test_search_and_walk_forward_run_to_completion(self):
        search = self.finish(self.start())
        self.assertEqual(search["status"], "completed", search["error"])
        self.assertEqual(len(search["result"]["cells"]), 3)
        self.assertIn("EMA", search["labels"]["indicator:EMA:10"])

        walk = self.finish(self.start(method="walk_forward", folds=3))
        self.assertEqual(walk["status"], "completed", walk["error"])
        self.assertEqual(len(walk["result"]["folds"]), 3)
        self.assertEqual(walk["done"], walk["total"])

    def test_short_history_fails_with_a_readable_reason(self):
        job = self.finish(self.start(limit_bars=300, ranges={"indicator:EMA:30": {"min": 100, "max": 250, "step": 50}}))
        self.assertEqual(job["status"], "failed")
        self.assertIn("Veri yetersiz", job["error"])

    def test_bad_requests_never_load_data(self):
        cases = [
            {"ranges": {"param:yok": {"min": 1, "max": 2, "step": 1}}},
            {"ranges": {"indicator:EMA:10": {"min": 5, "max": 2, "step": 1}}},
            {"ranges": {"indicator:EMA:10": {"min": 2, "max": 300, "step": 1}}, "method": "walk_forward", "folds": 8},
        ]
        for case in cases:
            with self.subTest(case):
                self.assertEqual(self.start(**case).status_code, 400)
        self.assertEqual(self.start(limit_bars=0).status_code, 422)
        strategy_routes._loader.load_data.assert_not_called()

    def test_other_users_see_nothing(self):
        job = self.finish(self.start())
        self.as_user(self.bob)
        self.assertEqual(self.client.get(self.url("tunables")).status_code, 404)
        self.assertEqual(self.start().status_code, 404)
        self.assertEqual(self.client.post(self.url("apply"), json={"values": {"field:stop_loss_pct": 3}}).status_code, 404)
        self.assertEqual(self.client.get(f"/api/optimizer/jobs/{job['job_id']}").status_code, 404)
        self.assertEqual(self.client.post(f"/api/optimizer/jobs/{job['job_id']}/cancel").status_code, 404)

    def test_apply_as_copy_then_in_place(self):
        values = {"indicator:EMA:10": 12, "field:stop_loss_pct": 3.5}
        copy = self.client.post(self.url("apply"), json={"values": values}).json()["strategy"]
        self.assertNotEqual(copy["id"], self.strategy["id"])
        self.assertEqual((copy["name"], copy["stop_loss_pct"], copy["bar_delay"]), ("EMA (optimize)", 3.5, 1))
        original = strategy_routes._repo.get_strategy(self.db, self.strategy["id"], self.alice.id)
        self.assertEqual(original["entry_rules"]["conditions"][0]["left"]["period"], 10)

        updated = self.client.post(self.url("apply"), json={"values": values, "as_copy": False}).json()["strategy"]
        self.assertEqual(updated["id"], self.strategy["id"])
        self.assertEqual(updated["entry_rules"]["conditions"][0]["left"]["period"], 12)
        self.assertEqual(updated["exit_rules"]["conditions"][0]["left"]["period"], 12)
        # Strateji değiştiği için eski anahtar artık yok: sessizce yok sayılmamalı.
        again = self.client.post(self.url("apply"), json={"values": values, "as_copy": False})
        self.assertEqual(again.status_code, 400)

    def test_monte_carlo(self):
        curve = [1000 * 1.01**i for i in range(30)]
        response = self.client.post("/api/optimizer/monte-carlo", json={"balances": curve})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["trades"], 29)
        self.assertEqual(self.client.post("/api/optimizer/monte-carlo", json={"balances": curve[:5]}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
