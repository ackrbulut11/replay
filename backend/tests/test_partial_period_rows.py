from __future__ import annotations

import unittest

import pandas as pd

from app.data.loader import DataLoader
from app.data.providers.base import drop_partial_period_rows


def _frame(dates: list[str]) -> pd.DataFrame:
    n = len(dates)
    return pd.DataFrame({
        "timestamp": pd.to_datetime(dates),
        "open": [100.0 + i for i in range(n)],
        "high": [110.0 + i for i in range(n)],
        "low": [90.0 + i for i in range(n)],
        "close": [105.0 + i for i in range(n)],
        "volume": [1000.0] * n,
    })


class TestDropPartialPeriodRows(unittest.TestCase):
    """Yahoo 1wk/1mo yanıtının sonundaki "son gün" satırı atılmalı."""

    def test_monthly_trailing_day_row_dropped(self):
        df = _frame(["2026-10-01", "2026-11-01", "2026-12-01", "2026-12-18"])
        out = drop_partial_period_rows(df, "1mo")
        self.assertEqual(
            out["timestamp"].dt.strftime("%Y-%m-%d").tolist(),
            ["2026-10-01", "2026-11-01", "2026-12-01"],
        )
        # Dönemin kendi satırı (ayın toplamı) korunur.
        self.assertEqual(out.iloc[-1]["open"], 102.0)

    def test_weekly_trailing_day_row_dropped(self):
        df = _frame(["2026-07-06", "2026-07-13", "2026-07-20", "2026-07-24"])
        out = drop_partial_period_rows(df, "1w")
        self.assertEqual(len(out), 3)

    def test_rows_accumulated_mid_series_dropped(self):
        # Eski sürümde parquet'e yazılmış, sonra yeni aylar eklenmiş seri.
        df = _frame(["2026-10-01", "2026-10-17", "2026-11-01", "2026-11-20", "2026-12-01"])
        out = drop_partial_period_rows(df, "1mo")
        self.assertEqual(
            out["timestamp"].dt.strftime("%Y-%m-%d").tolist(),
            ["2026-10-01", "2026-11-01", "2026-12-01"],
        )

    def test_bist_shifted_labels_kept(self):
        # BIST: İstanbul gece yarısı UTC'de bir önceki güne düşer; ayın son
        # günü / Pazar etiketleri gerçek dönemlerdir, atılmamalı.
        monthly = _frame(["2026-09-30", "2026-10-31", "2026-11-30"])
        self.assertEqual(len(drop_partial_period_rows(monthly, "1mo")), 3)
        weekly = _frame(["2026-06-28", "2026-07-05", "2026-07-12"])
        self.assertEqual(len(drop_partial_period_rows(weekly, "1w")), 3)

    def test_february_month_kept(self):
        df = _frame(["2026-02-01", "2026-03-01", "2026-04-01"])
        self.assertEqual(len(drop_partial_period_rows(df, "1mo")), 3)

    def test_other_timeframes_untouched(self):
        df = _frame(["2026-12-17", "2026-12-18"])
        self.assertIs(drop_partial_period_rows(df, "1d"), df)

    def test_cached_frame_normalization_cleans_old_parquet_rows(self):
        df = _frame(["2026-11-01", "2026-12-01", "2026-12-18"])
        out = DataLoader._normalize_cached_frame(df, "nasdaq", "1mo")
        self.assertEqual(len(out), 2)
        self.assertEqual(out.attrs.get("timeframe"), "1mo")


if __name__ == "__main__":
    unittest.main()
