"""
Binance'in KuCoin yedeği haftalık/aylık dilimleri doğru üretmeli (unittest).

Regresyon: KuCoin'de aylık aralık yok ve eşleme tablosu `1mo`'yu sessizce
`1day`e düşürüyordu — Binance'e ulaşılamadığında (bulut IP engeli) aylık
grafik günlük mumlarla açılıyordu. KuCoin'in haftalık mumları da Perşembe
başlıyor, Binance'inkiler Pazartesi. Artık ikisi de günlükten toplanır.

Testler ağa çıkmaz: KuCoin'in günlük cevabı sahtelenir.
"""

from __future__ import annotations

import unittest
from datetime import datetime
from unittest import mock

import pandas as pd

from app.data.providers.binance import BinanceProvider


def _daily(start: str, days: int) -> pd.DataFrame:
    ts = pd.date_range(start, periods=days, freq="D")
    return pd.DataFrame({
        "timestamp": ts,
        "open": [float(i + 1) for i in range(days)],
        "high": [float(i + 10) for i in range(days)],
        "low": [float(i + 0.5) for i in range(days)],
        "close": [float(i + 2) for i in range(days)],
        "volume": [1.0] * days,
    })


class TestKucoinResampled(unittest.TestCase):
    def setUp(self):
        self.provider = BinanceProvider()
        self.calls: list[tuple] = []
        original = BinanceProvider._fetch_kucoin_fallback

        def fake(provider, symbol, timeframe, start_time, end_time):
            if timeframe != "1d":
                return original(provider, symbol, timeframe, start_time, end_time)
            self.calls.append((timeframe, start_time))
            return _daily("2026-10-01", 61)  # 1 Eki – 30 Kas

        patcher = mock.patch.object(BinanceProvider, "_fetch_kucoin_fallback", fake)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_monthly_is_built_from_daily_with_month_start_labels(self):
        df = self.provider._fetch_kucoin_fallback(
            "BTCUSDT", "1mo", datetime(2026, 10, 15), datetime(2026, 12, 1)
        )
        self.assertEqual(df["timestamp"].dt.strftime("%Y-%m-%d").tolist(),
                         ["2026-10-01", "2026-11-01"])
        october = df.iloc[0]
        self.assertEqual(october["open"], 1.0)        # ilk günün açılışı
        self.assertEqual(october["close"], 32.0)      # 31. günün kapanışı
        self.assertEqual(october["high"], 40.0)
        self.assertEqual(october["low"], 0.5)
        self.assertEqual(october["volume"], 31.0)
        # Ay ortasından istense de ilk ay eksik kalmasın: başlangıç ay başına çekilir.
        self.assertEqual(self.calls, [("1d", datetime(2026, 10, 1))])

    def test_weekly_starts_on_monday(self):
        df = self.provider._fetch_kucoin_fallback(
            "BTCUSDT", "1w", datetime(2026, 10, 8), datetime(2026, 12, 1)
        )
        self.assertTrue((df["timestamp"].dt.dayofweek == 0).all())
        # 8 Ekim Perşembe -> haftanın Pazartesisi 5 Ekim.
        self.assertEqual(self.calls, [("1d", datetime(2026, 10, 5))])

    def test_unknown_timeframe_is_rejected_not_silently_daily(self):
        with self.assertRaises(ValueError):
            self.provider._fetch_kucoin_fallback(
                "BTCUSDT", "3d", datetime(2026, 10, 1), datetime(2026, 12, 1)
            )


if __name__ == "__main__":
    unittest.main()
