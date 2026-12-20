"""
Açılışta favori ısıtma (bkz. app/data/warmup.py).

Hiçbir test gerçek sağlayıcıya gitmez: yükleyici ve veritabanı taklit edilir
ya da bellek içi SQLite kullanılır.
"""

from __future__ import annotations

import threading
import time
import unittest
from datetime import datetime, timedelta
from unittest import mock

import pandas as pd
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import main
from app.api.routes import market as market_route
from app.auth.dependencies import MarketPrincipal, get_market_principal
from app.core.config import settings
from app.data import warmup
from app.data.warmup import (
    collect_favorite_symbols,
    default_history_start,
    rank_favorite_symbols,
    start_warmup_thread,
    warm_market_cache,
)
from app.database.models import User, Watchlist
from app.database.postgres import Base

PROVIDERS = ["binance", "bist", "nasdaq", "forex"]
NOW = datetime(2026, 12, 12, 10, 30)


def favorites(*pairs, extra_groups=None):
    items = [{"provider": p, "symbol": s} for p, s in pairs]
    return [{"id": "favoriler", "name": "Favoriler", "items": items}, *(extra_groups or [])]


class TestDefaultHistoryStart(unittest.TestCase):
    def test_windows_per_timeframe(self):
        expected = {
            "1mo": 20 * 365, "1w": 10 * 365, "1d": 10 * 365,
            "4h": 3 * 365, "1h": 3 * 365,
            "15m": 182, "5m": 182, "1m": 182,
        }
        for tf, days in expected.items():
            with self.subTest(tf=tf):
                self.assertEqual(default_history_start(tf, NOW), NOW - timedelta(days=days))

    def test_market_data_route_uses_the_same_window(self):
        """Isıtma, grafiğin başlangıçsız isteğinin aralığının AYNISINI yüklemeli."""
        captured = {}

        def fake_load(**kwargs):
            captured.update(kwargs)
            return pd.DataFrame(columns=["timestamp", "open", "high", "low", "close", "volume"])

        main.app.dependency_overrides[get_market_principal] = lambda: MarketPrincipal(id="w", is_guest=False)
        market_route._rate_limiter.reset()
        try:
            with mock.patch.object(market_route.loader, "load_data", side_effect=fake_load):
                for tf in ("1d", "4h", "15m", "1mo"):
                    with self.subTest(tf=tf):
                        response = TestClient(main.app).get(
                            f"/api/market/data?provider=binance&symbol=BTCUSDT&timeframe={tf}"
                        )
                        self.assertEqual(response.status_code, 200)
                        self.assertEqual(
                            captured["start_time"], default_history_start(tf, captured["end_time"])
                        )
        finally:
            main.app.dependency_overrides.clear()
            market_route._rate_limiter.reset()


class TestRankFavorites(unittest.TestCase):
    def test_popularity_then_first_seen_order(self):
        lists = [
            favorites(("binance", "ETHUSDT"), ("bist", "THYAO")),
            favorites(("bist", "THYAO"), ("nasdaq", "AAPL")),
            favorites(("bist", "THYAO"), ("nasdaq", "AAPL"), ("binance", "SOLUSDT")),
        ]
        self.assertEqual(
            rank_favorite_symbols(lists, PROVIDERS, 10),
            [("bist", "THYAO"), ("nasdaq", "AAPL"), ("binance", "ETHUSDT"), ("binance", "SOLUSDT")],
        )

    def test_duplicate_within_one_user_counts_once(self):
        lists = [
            favorites(("binance", "BTCUSDT"), ("binance", "btcusdt"), ("BINANCE", "BTCUSDT")),
            favorites(("nasdaq", "AAPL")),
            favorites(("nasdaq", "AAPL")),
        ]
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, 10)[0], ("nasdaq", "AAPL"))

    def test_normalization(self):
        lists = [favorites((" Binance ", " btcusdt "))]
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, 10), [("binance", "BTCUSDT")])

    def test_limit(self):
        lists = [favorites(*[("binance", f"S{i}USDT") for i in range(30)])]
        self.assertEqual(len(rank_favorite_symbols(lists, PROVIDERS, 7)), 7)
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, 0), [])
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, -3), [])

    def test_unsupported_provider_is_skipped(self):
        lists = [favorites(("kraken", "XBTUSD"), ("binance", "BTCUSDT"))]
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, 10), [("binance", "BTCUSDT")])

    def test_only_favorites_list_counts_and_sections_are_skipped(self):
        lists = [
            [
                {"id": "ozel-1", "items": [{"provider": "binance", "symbol": "DOGEUSDT"}]},
                {
                    "id": "favoriler",
                    "items": [
                        {"provider": "bist", "symbol": "Bankalar", "kind": "section"},
                        {"provider": "bist", "symbol": "GARAN", "kind": "symbol"},
                    ],
                },
            ]
        ]
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, 10), [("bist", "GARAN")])

    def test_malformed_json_is_tolerated(self):
        lists = [
            None,
            {"id": "favoriler"},
            "bozuk",
            [None, 5, {"id": "favoriler", "items": "yok"}],
            [{"id": "favoriler", "items": [None, {"provider": None, "symbol": "X"}, {"symbol": "Y"}, {"provider": "bist"}]}],
            favorites(("bist", "THYAO")),
        ]
        self.assertEqual(rank_favorite_symbols(lists, PROVIDERS, 10), [("bist", "THYAO")])

    def test_accepts_generator(self):
        gen = (lst for lst in [favorites(("bist", "THYAO")), favorites(("bist", "THYAO"), ("nasdaq", "AAPL"))])
        self.assertEqual(rank_favorite_symbols(gen, PROVIDERS, 10), [("bist", "THYAO"), ("nasdaq", "AAPL")])


class TestCollectFavorites(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = create_engine(
            "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
        )
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine)()

    def tearDown(self) -> None:
        self.db.close()
        Base.metadata.drop_all(bind=self.engine)

    def test_reads_every_users_watchlist(self):
        for i, favs in enumerate(
            [
                favorites(("bist", "THYAO")),
                favorites(("bist", "THYAO"), ("nasdaq", "NVDA")),
                favorites(("forex", "EUR/USD")),
            ]
        ):
            user = User(id=f"u{i}", email=f"u{i}@example.com", name=f"U{i}")
            self.db.add(user)
            self.db.add(Watchlist(user_id=user.id, lists=favs))
        self.db.commit()

        self.assertEqual(
            collect_favorite_symbols(self.db, PROVIDERS, 10),
            [("bist", "THYAO"), ("nasdaq", "NVDA"), ("forex", "EUR/USD")],
        )

    def test_empty_database(self):
        self.assertEqual(collect_favorite_symbols(self.db, PROVIDERS, 10), [])


class TestWarmMarketCache(unittest.TestCase):
    def test_loads_timeframe_major_with_default_window(self):
        load = mock.Mock()
        sleeps = []
        report = warm_market_cache(
            [("bist", "THYAO"), ("nasdaq", "AAPL")],
            ["1d", "4h"],
            load,
            now=lambda: NOW,
            gap_seconds=0.25,
            sleep=sleeps.append,
        )
        calls = [(c.kwargs["provider_name"], c.kwargs["symbol"], c.kwargs["timeframe"]) for c in load.call_args_list]
        self.assertEqual(
            calls,
            [("bist", "THYAO", "1d"), ("nasdaq", "AAPL", "1d"), ("bist", "THYAO", "4h"), ("nasdaq", "AAPL", "4h")],
        )
        for c in load.call_args_list:
            self.assertEqual(c.kwargs["end_time"], NOW)
            self.assertEqual(c.kwargs["start_time"], default_history_start(c.kwargs["timeframe"], NOW))
        self.assertEqual(sleeps, [0.25, 0.25, 0.25], "ilk istekten önce beklenmez, sonrakiler arasında beklenir")
        self.assertEqual(len(report.warmed), 4)
        self.assertEqual(report.failed, [])
        self.assertFalse(report.stopped)

    def test_failure_does_not_stop_the_round(self):
        def load(**kwargs):
            if kwargs["symbol"] == "BAD":
                raise RuntimeError("429")

        report = warm_market_cache(
            [("binance", "BAD"), ("binance", "BTCUSDT")], ["1d"], load, now=lambda: NOW, gap_seconds=0
        )
        self.assertEqual(report.failed, ["binance:BAD:1d"])
        self.assertEqual(report.warmed, ["binance:BTCUSDT:1d"])

    def test_preset_stop_event_loads_nothing(self):
        stop = threading.Event()
        stop.set()
        load = mock.Mock()
        report = warm_market_cache([("bist", "THYAO")], ["1d"], load, now=lambda: NOW, stop_event=stop)
        load.assert_not_called()
        self.assertTrue(report.stopped)

    def test_stop_during_gap_interrupts_wait(self):
        stop = threading.Event()

        def load(**_):
            stop.set()  # ilk yüklemeden sonra kapanış geliyor

        started = time.monotonic()
        report = warm_market_cache(
            [("bist", "THYAO"), ("nasdaq", "AAPL")], ["1d"], load,
            now=lambda: NOW, stop_event=stop, gap_seconds=30,
        )
        self.assertLess(time.monotonic() - started, 5, "durdurma, 30 sn'lik beklemeyi kesmeli")
        self.assertTrue(report.stopped)
        self.assertEqual(report.warmed, ["bist:THYAO:1d"])

    def test_empty_targets(self):
        load = mock.Mock()
        report = warm_market_cache([], ["1d"], load, now=lambda: NOW)
        load.assert_not_called()
        self.assertEqual(report.warmed, [])


class TestWarmupThread(unittest.TestCase):
    def test_thread_collects_and_loads(self):
        from app.data.loader import loader

        done = threading.Event()
        loaded = []

        def fake_load(**kwargs):
            loaded.append((kwargs["provider_name"], kwargs["symbol"], kwargs["timeframe"]))
            if len(loaded) == 2:
                done.set()

        with mock.patch.object(warmup, "collect_favorite_symbols", return_value=[("bist", "THYAO"), ("nasdaq", "AAPL")]), \
                mock.patch.object(loader, "load_data", side_effect=fake_load):
            thread = start_warmup_thread(
                delay_seconds=0, timeframes=["1d"], max_symbols=5, gap_seconds=0, stop_event=threading.Event()
            )
            self.assertTrue(thread.daemon, "kapanışı bekletmemeli")
            self.assertTrue(done.wait(5))
            thread.join(5)
        self.assertEqual(loaded, [("bist", "THYAO", "1d"), ("nasdaq", "AAPL", "1d")])

    def test_stop_before_delay_skips_everything(self):
        from app.data.loader import loader

        stop = threading.Event()
        with mock.patch.object(warmup, "collect_favorite_symbols") as collect, \
                mock.patch.object(loader, "load_data") as load:
            thread = start_warmup_thread(
                delay_seconds=30, timeframes=["1d"], max_symbols=5, gap_seconds=0, stop_event=stop
            )
            stop.set()
            thread.join(5)
            self.assertFalse(thread.is_alive())
        collect.assert_not_called()
        load.assert_not_called()

    def test_collection_error_does_not_crash_thread(self):
        with mock.patch.object(warmup, "collect_favorite_symbols", side_effect=RuntimeError("db yok")):
            thread = start_warmup_thread(
                delay_seconds=0, timeframes=["1d"], max_symbols=5, gap_seconds=0, stop_event=threading.Event()
            )
            thread.join(5)
        self.assertFalse(thread.is_alive())


class TestLifespanWiring(unittest.TestCase):
    """Lifespan, ayara göre ısıtmayı başlatmalı ya da hiç başlatmamalı."""

    def run_app(self, enabled: bool):
        with mock.patch.object(settings, "WARMUP_ON_STARTUP", enabled), \
                mock.patch.object(settings, "WARMUP_TIMEFRAMES", " 1d, 4h ,,"), \
                mock.patch.object(settings, "ENABLE_SCHEDULER", False), \
                mock.patch.object(main, "warm_binance_endpoint"), \
                mock.patch.object(warmup, "start_warmup_thread") as start:
            with TestClient(main.app):
                pass
        return start

    def test_disabled_does_not_start(self):
        self.run_app(False).assert_not_called()

    def test_enabled_starts_with_parsed_settings_and_stops_on_shutdown(self):
        start = self.run_app(True)
        start.assert_called_once()
        kwargs = start.call_args.kwargs
        self.assertEqual(kwargs["timeframes"], ["1d", "4h"])
        self.assertEqual(kwargs["max_symbols"], settings.WARMUP_MAX_SYMBOLS)
        self.assertTrue(kwargs["stop_event"].is_set(), "kapanışta durdurma olayı tetiklenmeli")

    def test_tests_run_with_warmup_disabled(self):
        self.assertFalse(settings.WARMUP_ON_STARTUP)


if __name__ == "__main__":
    unittest.main()
