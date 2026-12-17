"""
Yeni kullaniciya otomatik eklenen (onerilen) stratejiler (unittest).

Yeni hesap bos bir strateji listesiyle aciliyordu; kullanici neyi deneyecegini
bilemiyordu. Artik ilk giriste gercek veride maliyet sonrasi karli cikan
sablonlar hesaba normal stratejiler olarak eklenir.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import main
from app.core.config import settings
from app.database.models import Strategy, User
from app.database.postgres import SessionLocal
from app.engines.strategy_repository import StrategyRepository
from app.rules.templates import default_templates
from app.rules.validation import validate_strategy

client = TestClient(main.app)
EMAIL = "seed.trader@example.com"
CLAIMS = {
    "sub": "google-sub-seed",
    "email": EMAIL,
    "email_verified": True,
    "name": "Seed Trader",
    "picture": "",
}


def _cleanup() -> None:
    db = SessionLocal()
    try:
        user = db.query(User).filter(User.email == EMAIL).first()
        if user:
            db.query(Strategy).filter(Strategy.user_id == user.id).delete()
            db.delete(user)
            db.commit()
    finally:
        db.close()


def _login():
    with patch.object(settings, "GOOGLE_CLIENT_ID", "test-client-id"), \
         patch.object(settings, "DEV_LOGIN_TOKEN", ""), \
         patch("app.auth.router.id_token.verify_oauth2_token", return_value=CLAIMS):
        return client.post("/api/auth/google", json={"credential": "gecerli"})


class TestDefaultTemplates(unittest.TestCase):
    def test_there_are_recommended_templates(self):
        self.assertGreaterEqual(len(default_templates()), 3)

    def test_recommended_templates_are_valid_and_documented(self):
        for template in default_templates():
            with self.subTest(key=template["key"]):
                self.assertEqual(validate_strategy(template["strategy"]), [])
                self.assertTrue(template.get("evidence"), "onerilen sablon kanitini tasimali")


class TestSeedOnFirstLogin(unittest.TestCase):
    def setUp(self) -> None:
        _cleanup()

    def tearDown(self) -> None:
        _cleanup()

    def _names(self) -> list[str]:
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.email == EMAIL).one()
            return [s["name"] for s in StrategyRepository().list_strategies(db, user.id)]
        finally:
            db.close()

    def test_new_user_gets_default_strategies(self):
        self.assertEqual(_login().status_code, 200)
        expected = {t["name"] for t in default_templates()}
        self.assertEqual(set(self._names()), expected)

    def test_second_login_does_not_duplicate(self):
        """Yalnizca hesap ilk olusurken eklenir; sonraki girisler dokunmaz."""
        _login()
        _login()
        names = self._names()
        self.assertEqual(len(names), len(set(names)))

    def test_deleted_defaults_do_not_come_back(self):
        """Kullanici sildiyse bir sonraki giriste geri gelmemeli."""
        _login()
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.email == EMAIL).one()
            db.query(Strategy).filter(Strategy.user_id == user.id).delete()
            db.commit()
        finally:
            db.close()
        _login()
        self.assertEqual(self._names(), [])

    def test_existing_account_gets_defaults_once(self):
        """Bu ozellikten ONCE acilmis hesap (bayrak kapali) bir sonraki giriste alir."""
        db = SessionLocal()
        try:
            db.add(User(google_id=CLAIMS["sub"], email=EMAIL, name="Eski Hesap"))
            db.commit()
        finally:
            db.close()
        _login()
        self.assertEqual(set(self._names()), {t["name"] for t in default_templates()})

    def test_seeding_failure_does_not_block_login_and_retries(self):
        with patch.object(StrategyRepository, "seed_default_strategies", side_effect=RuntimeError("x")):
            self.assertEqual(_login().status_code, 200)
        self.assertEqual(self._names(), [])
        # Bayrak kapali kaldigi icin bir sonraki giriste yeniden denenir.
        _login()
        self.assertEqual(len(self._names()), len(default_templates()))


if __name__ == "__main__":
    unittest.main()
