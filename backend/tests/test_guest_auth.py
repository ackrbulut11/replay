"""
Misafir girişi (unittest).

Misafir veritabanına yazılmaz; token'ı yalnızca piyasa uçlarında geçerlidir ve
orada da 1h/4h/1d ile, en fazla birkaç sembollük fiyat listesiyle sınırlıdır.
"""

from __future__ import annotations

import unittest
import unittest.mock

import pandas as pd
from fastapi.testclient import TestClient

import main
from app.api.routes import market as market_route
from app.auth import router as auth_router
from app.core.config import settings
from app.database.models import User
from app.database.postgres import SessionLocal

client = TestClient(main.app)

_EMPTY_FRAME = pd.DataFrame(columns=["timestamp", "open", "high", "low", "close", "volume"])

# Misafir token'ıyla 401 dönmesi gereken, kullanıcıya bağlı uçlar.
USER_ONLY_PATHS = [
    "/api/auth/me",
    "/api/strategy/list",
    "/api/alerts/list",
    "/api/journal/trades",
    "/api/watchlist",
    "/api/chart-settings",
]


def _reset_limiters() -> None:
    auth_router._auth_rate_limiter.reset()
    market_route._rate_limiter.reset()
    market_route._guest_rate_limiter.reset()


def _guest_headers() -> dict[str, str]:
    response = client.post("/api/auth/guest")
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


class TestGuestLogin(unittest.TestCase):
    def setUp(self) -> None:
        _reset_limiters()

    def tearDown(self) -> None:
        _reset_limiters()

    def test_returns_guest_user_without_db_row(self):
        db = SessionLocal()
        try:
            before = db.query(User).count()
        finally:
            db.close()

        response = client.post("/api/auth/guest")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertTrue(body["user"]["is_guest"])
        self.assertTrue(body["user"]["id"].startswith("guest:"))
        self.assertNotIn("refresh_token", response.cookies)

        db = SessionLocal()
        try:
            self.assertEqual(db.query(User).count(), before, "Misafir girişi kullanıcı satırı açtı")
        finally:
            db.close()

    def test_guest_token_is_rejected_on_user_endpoints(self):
        headers = _guest_headers()
        for path in USER_ONLY_PATHS:
            with self.subTest(path=path):
                self.assertEqual(client.get(path, headers=headers).status_code, 401)


class TestGuestMarketAccess(unittest.TestCase):
    def setUp(self) -> None:
        _reset_limiters()
        self.headers = _guest_headers()

    def tearDown(self) -> None:
        _reset_limiters()

    def test_symbol_search_is_open(self):
        response = client.get("/api/market/symbols", headers=self.headers)
        self.assertEqual(response.status_code, 200)

    def test_only_hourly_and_daily_timeframes(self):
        with unittest.mock.patch.object(market_route.loader, "load_data", return_value=_EMPTY_FRAME), \
                unittest.mock.patch.object(market_route.loader, "get_window", return_value=_EMPTY_FRAME):
            for tf in ("1h", "4h", "1d"):
                with self.subTest(tf=tf):
                    data = client.get(
                        f"/api/market/data?provider=binance&symbol=BTCUSDT&timeframe={tf}",
                        headers=self.headers,
                    )
                    self.assertEqual(data.status_code, 200)
                    window = client.get(
                        f"/api/market/window?provider=binance&symbol=BTCUSDT&timeframe={tf}&anchor=1700000000",
                        headers=self.headers,
                    )
                    self.assertEqual(window.status_code, 200)
            for tf in ("1m", "5m", "15m", "1w", "1mo"):
                with self.subTest(tf=tf):
                    data = client.get(
                        f"/api/market/data?provider=binance&symbol=BTCUSDT&timeframe={tf}",
                        headers=self.headers,
                    )
                    self.assertEqual(data.status_code, 403)
                    window = client.get(
                        f"/api/market/window?provider=binance&symbol=BTCUSDT&timeframe={tf}&anchor=1700000000",
                        headers=self.headers,
                    )
                    self.assertEqual(window.status_code, 403)

    def test_replay_coverage_is_closed(self):
        response = client.get(
            "/api/market/coverage?provider=binance&symbol=BTCUSDT&timeframe=1d",
            headers=self.headers,
        )
        self.assertEqual(response.status_code, 403)

    def test_quote_list_is_capped(self):
        limit = settings.GUEST_MAX_QUOTE_SYMBOLS
        allowed = ",".join(f"binance:S{i}USDT" for i in range(limit))
        too_many = ",".join(f"binance:S{i}USDT" for i in range(limit + 1))
        with unittest.mock.patch.object(market_route.loader, "load_data", return_value=_EMPTY_FRAME):
            self.assertEqual(
                client.get(f"/api/market/quotes?items={allowed}", headers=self.headers).status_code, 200
            )
            self.assertEqual(
                client.get(f"/api/market/quotes?items={too_many}", headers=self.headers).status_code, 403
            )

    def test_rate_limit_is_per_ip_not_per_token(self):
        # Her istek için yeni misafir token'ı almak sınırı sıfırlamamalı.
        limit = market_route._guest_rate_limiter._max_requests
        for _ in range(limit):
            auth_router._auth_rate_limiter.reset()
            self.assertEqual(
                client.get("/api/market/symbols", headers=_guest_headers()).status_code, 200
            )
        auth_router._auth_rate_limiter.reset()
        blocked = client.get("/api/market/symbols", headers=_guest_headers())
        self.assertEqual(blocked.status_code, 429)


if __name__ == "__main__":
    unittest.main()
