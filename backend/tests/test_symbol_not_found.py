"""
Olmayan sembol: sağlayıcı açıkça "yok" dediğinde yeniden deneme/yedek yok,
API 404 ``symbol_not_found`` döner (eskiden ~11 sn sürüp 200 ``[]``).
"""

from __future__ import annotations

import unittest
from datetime import datetime
from unittest import mock

from fastapi.testclient import TestClient

from app.auth.dependencies import MarketPrincipal, get_current_user, get_market_principal
from app.data.providers import binance as binance_mod
from app.data.providers.base import SymbolNotFoundError
from app.database.models import User


class _Resp:
    def __init__(self, status: int, payload):
        self.status_code = status
        self._payload = payload

    def json(self):
        return self._payload


class TestBinanceInvalidSymbol(unittest.TestCase):
    def test_invalid_symbol_raises_without_fallback(self):
        session = mock.Mock()
        session.get.return_value = _Resp(400, {"code": -1121, "msg": "Invalid symbol."})
        provider = binance_mod.BinanceProvider()
        with mock.patch.object(binance_mod, "_thread_session", return_value=session), \
                mock.patch.object(binance_mod, "get_ordered_endpoints", return_value=["https://a", "https://b"]), \
                mock.patch.object(provider, "_fetch_kucoin_fallback") as kucoin:
            with self.assertRaises(SymbolNotFoundError):
                provider.fetch_ohlcv("NOPE", "1d", datetime(2024, 1, 1), datetime(2024, 2, 1))
        kucoin.assert_not_called()
        # İlk yansının cevabı yeterli: ikinciye gidilmez.
        self.assertEqual(session.get.call_count, 1)

    def test_other_400_is_still_unreachable(self):
        session = mock.Mock()
        session.get.return_value = _Resp(400, {"code": -1100, "msg": "Illegal characters"})
        provider = binance_mod.BinanceProvider()
        with mock.patch.object(binance_mod, "_thread_session", return_value=session), \
                mock.patch.object(binance_mod, "get_ordered_endpoints", return_value=["https://a"]):
            self.assertIsNone(provider._fetch_page({"symbol": "X"}))

    def test_is_runtime_error_for_old_callers(self):
        self.assertTrue(issubclass(SymbolNotFoundError, RuntimeError))


class TestApiMapsTo404(unittest.TestCase):
    def setUp(self):
        from main import app

        self.app = app
        app.dependency_overrides[get_market_principal] = lambda: MarketPrincipal(id="snf-user", is_guest=False)
        # /patterns gibi piyasa dışı uçlar hâlâ gerçek kullanıcı ister.
        app.dependency_overrides[get_current_user] = lambda: User(id="snf-user", email="s@example.com")
        self.client = TestClient(app)

    def tearDown(self):
        self.app.dependency_overrides.pop(get_market_principal, None)
        self.app.dependency_overrides.pop(get_current_user, None)

    def _assert_404(self, r):
        self.assertEqual(r.status_code, 404, r.text)
        body = r.json()
        self.assertEqual((body["code"], body["source"], body["retryable"]), ("symbol_not_found", "data", False))
        self.assertIn("NOPE", body["message"])

    def test_market_data(self):
        from app.data.loader import loader

        with mock.patch.object(loader, "load_data", side_effect=SymbolNotFoundError("yok: NOPE")):
            self._assert_404(self.client.get("/api/market/data?provider=binance&symbol=NOPE&timeframe=1d"))

    def test_market_window(self):
        from app.data.loader import loader

        with mock.patch.object(loader, "get_window", side_effect=SymbolNotFoundError("yok: NOPE")):
            self._assert_404(self.client.get(
                "/api/market/window?provider=binance&symbol=NOPE&timeframe=1h&anchor=1700000000"))

    def test_uncaught_in_route_uses_global_handler(self):
        from app.api.routes import patterns
        from app.data.loader import loader

        with mock.patch.object(loader, "load_data", side_effect=SymbolNotFoundError("yok: NOPE")):
            r = self.client.post("/api/patterns/search", json={
                "provider": "binance", "symbol": "NOPE", "timeframe": "1d",
                "condition_group": {"logic": "AND", "conditions": [
                    {"left": {"type": "price", "field": "close"}, "operator": ">",
                     "right": {"type": "value", "value": 1}}]},
            })
        self.assertIsNotNone(patterns)
        self._assert_404(r)


if __name__ == "__main__":
    unittest.main()
