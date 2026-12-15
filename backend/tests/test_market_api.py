"""
Piyasa verisi uclarinin korunmasi (unittest).

Bu uclarin tamami eskiden herkese acikti: /data tek istekle onlarca sayfalik
saglayici indirmesi tetikleyebildigi icin backend, herkesin kullanabilecegi
sinirsiz bir piyasa verisi proxy'sine donusuyordu.
"""

from __future__ import annotations

import unittest
import unittest.mock

from fastapi.testclient import TestClient

import main
from app.api.routes import market as market_route
from app.auth.dependencies import get_current_user
from app.database.models import User

client = TestClient(main.app)

# Kimlik dogrulamasi disindaki davranisi test etmek icin sahte kullanici.
_FAKE_USER = User(id="market-test-user", email="market@example.com", name="Market")

PROTECTED_PATHS = [
    "/api/market/symbols",
    "/api/market/search?q=BTC",
    "/api/market/quotes?items=binance:BTCUSDT",
    "/api/market/coverage?provider=binance&symbol=BTCUSDT&timeframe=1d",
    "/api/market/window?provider=binance&symbol=BTCUSDT&timeframe=1d&anchor=1700000000",
    "/api/market/data?provider=binance&symbol=BTCUSDT&timeframe=1d",
]


class TestMarketAuth(unittest.TestCase):
    def setUp(self) -> None:
        market_route._rate_limiter.reset()

    def tearDown(self) -> None:
        main.app.dependency_overrides.clear()
        market_route._rate_limiter.reset()

    def test_all_market_endpoints_require_auth(self):
        for path in PROTECTED_PATHS:
            with self.subTest(path=path):
                response = client.get(path)
                self.assertEqual(
                    response.status_code, 401, f"{path} kimlik dogrulamasi istemiyor"
                )

    def test_authenticated_request_is_allowed(self):
        main.app.dependency_overrides[get_current_user] = lambda: _FAKE_USER
        # Aga cikmayan uc: sembol katalogu bellekten donuyor.
        response = client.get("/api/market/symbols")
        self.assertEqual(response.status_code, 200)
        self.assertIsInstance(response.json(), list)


class TestMarketRateLimit(unittest.TestCase):
    def setUp(self) -> None:
        market_route._rate_limiter.reset()
        main.app.dependency_overrides[get_current_user] = lambda: _FAKE_USER

    def tearDown(self) -> None:
        main.app.dependency_overrides.clear()
        market_route._rate_limiter.reset()

    def test_limit_blocks_flood_from_one_user(self):
        limit = market_route._rate_limiter._max_requests
        for _ in range(limit):
            self.assertEqual(client.get("/api/market/symbols").status_code, 200)

        blocked = client.get("/api/market/symbols")
        self.assertEqual(blocked.status_code, 429)
        self.assertIn("retry-after", {k.lower() for k in blocked.headers})


class TestQuoteFailureCache(unittest.TestCase):
    """Yüklenemeyen sembol fiyat tablosunda kısa süre yeniden denenmez."""

    def setUp(self) -> None:
        market_route._rate_limiter.reset()
        market_route._quote_failures.clear()
        main.app.dependency_overrides[get_current_user] = lambda: _FAKE_USER

    def tearDown(self) -> None:
        main.app.dependency_overrides.clear()
        market_route._rate_limiter.reset()
        market_route._quote_failures.clear()

    def test_failed_symbol_is_not_retried_within_ttl(self):
        calls: list[str] = []

        def fake_load(provider_name, symbol, timeframe, start_time, end_time):
            calls.append(symbol)
            raise RuntimeError("sağlayıcı düştü")

        with unittest.mock.patch.object(market_route.loader, "load_data", side_effect=fake_load):
            first = client.get("/api/market/quotes?items=binance:BROKEN")
            second = client.get("/api/market/quotes?items=binance:BROKEN")

        self.assertEqual(first.status_code, 200)
        self.assertIsNone(first.json()[0]["lastPrice"])
        self.assertIsNone(second.json()[0]["lastPrice"])
        self.assertEqual(calls, ["BROKEN"], "Başarısız sembol TTL içinde yeniden yüklendi")

    def test_failed_symbol_is_retried_after_ttl(self):
        import pandas as pd

        frame = pd.DataFrame({
            "timestamp": pd.to_datetime(["2024-01-01", "2024-01-02"]),
            "open": [1.0, 2.0], "high": [2.0, 3.0], "low": [0.5, 1.5],
            "close": [1.5, 2.5], "volume": [1.0, 1.0],
        })
        # Hata 0. saniyede kaydedildi; şimdi TTL'den sonrası.
        market_route._quote_failures[("binance", "BACK")] = 0.0
        with unittest.mock.patch.object(market_route.loader, "load_data", return_value=frame), \
                unittest.mock.patch.object(market_route.time, "monotonic",
                                           return_value=market_route.QUOTE_FAILURE_TTL_SECONDS + 1):
            response = client.get("/api/market/quotes?items=binance:BACK")

        self.assertEqual(response.json()[0]["lastPrice"], 2.5)
        self.assertNotIn(("binance", "BACK"), market_route._quote_failures)


if __name__ == "__main__":
    unittest.main()
