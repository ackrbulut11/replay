"""``GET /strategy/evaluations?strategy_id=`` — sunucu tarafı filtre, eski davranış korunur."""

from __future__ import annotations

import unittest

from fastapi.testclient import TestClient

from app.api.routes import strategy as strategy_routes
from app.auth.dependencies import get_current_user
from app.database.models import Strategy, StrategyEvaluation, User
from app.database.postgres import SessionLocal
from main import app
from tests.test_api_errors import _payload

PREFIX = "eval-filter-"


class TestEvaluationsFilter(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = SessionLocal()
        cls.user = User(id=f"{PREFIX}user", email=f"{PREFIX}u@example.com", name="U")
        cls.db.add(cls.user)
        cls.db.commit()
        repo = strategy_routes._repo
        cls.s1 = repo.create_strategy(cls.db, _payload(f"{PREFIX}a"), user_id=cls.user.id)
        cls.s2 = repo.create_strategy(cls.db, _payload(f"{PREFIX}b"), user_id=cls.user.id)
        for s in (cls.s1, cls.s2):
            repo.save_evaluation(
                db=cls.db, user_id=cls.user.id, strategy_id=s["id"], strategy_name=s["name"],
                request={"provider": "binance", "symbol": "BTCUSDT", "timeframe": "1d"},
                result={"total_trades": 0, "signals": []},
            )
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls):
        app.dependency_overrides.pop(get_current_user, None)
        for model in (StrategyEvaluation, Strategy):
            cls.db.query(model).filter(model.user_id == cls.user.id).delete(synchronize_session=False)
        cls.db.query(User).filter(User.id == cls.user.id).delete(synchronize_session=False)
        cls.db.commit()
        cls.db.close()

    def setUp(self):
        app.dependency_overrides[get_current_user] = lambda: self.user

    def test_without_filter_returns_all(self):
        body = self.client.get("/api/strategy/evaluations").json()
        self.assertEqual(body["count"], 2)

    def test_filter_returns_only_that_strategy(self):
        body = self.client.get(f"/api/strategy/evaluations?strategy_id={self.s1['id']}").json()
        self.assertEqual(body["count"], 1)
        self.assertEqual(body["evaluations"][0]["strategy_id"], self.s1["id"])


if __name__ == "__main__":
    unittest.main()
