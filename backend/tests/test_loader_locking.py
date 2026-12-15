"""
DataLoader kilit düzeni (unittest).

Sağlayıcı çağrısı eskiden sembolün DOSYA kilidi içinde yapılıyordu: bir istek
kuyruğu ya da öneki indirirken aynı sembolün RAM'de hazır duran verisini
isteyen her istek de bekliyordu (perf logunda `ram_hits=1, provider_calls=0`
ama 3–5 sn). Artık dosya kilidi yalnızca okuma/yazma süresince tutulur;
aynı parçanın iki kez indirilmesini ayrı indirme kilitleri önler.

Testler ağa çıkmaz: sahte sağlayıcı ve geçici bir storage dizini kullanılır.
"""

from __future__ import annotations

import shutil
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta

import pandas as pd

from app.data.loader import DataLoader


def _daily(start: datetime, end: datetime) -> pd.DataFrame:
    rows = []
    cursor = start.replace(hour=0, minute=0, second=0, microsecond=0)
    while cursor <= end:
        rows.append({
            "timestamp": cursor, "open": 1.0, "high": 2.0,
            "low": 0.5, "close": 1.5, "volume": 10.0,
        })
        cursor += timedelta(days=1)
    return pd.DataFrame(rows)


class GatedProvider:
    """Kapı açılana kadar indirmeyi bekleten, çağrı sayan sahte sağlayıcı."""

    def __init__(self):
        self.calls: list[tuple[datetime, datetime]] = []
        self.gate = threading.Event()
        self.gate.set()
        self.entered = threading.Event()

    def fetch_ohlcv(self, symbol, timeframe, start_time, end_time):
        self.calls.append((start_time, end_time))
        self.entered.set()
        self.gate.wait(timeout=10)
        return _daily(max(start_time, datetime(2000, 1, 1)), end_time)


class TestLoaderLocking(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp
        self.provider = GatedProvider()
        self.loader.providers["binance"] = self.provider
        self.end = datetime(2024, 6, 1)

    def tearDown(self) -> None:
        self.provider.gate.set()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _load(self, start: datetime, end: datetime):
        return self.loader.load_data(
            provider_name="binance", symbol="TEST", timeframe="1d",
            start_time=start, end_time=end,
        )

    def test_covered_read_does_not_wait_for_running_download(self):
        """Önek indirilirken önbellekteki aralığı isteyen hemen dönmeli."""
        # Önbelleği doldur (geçmiş bir aralık: bitiş kesin kapsanır).
        self._load(self.end - timedelta(days=100), self.end)
        self.provider.calls.clear()

        # Daha eski geçmişi isteyen bir indirme başlat ve kapıda beklet.
        self.provider.gate.clear()
        self.provider.entered.clear()
        deepening = threading.Thread(
            target=self._load, args=(self.end - timedelta(days=300), self.end)
        )
        deepening.start()
        self.assertTrue(self.provider.entered.wait(timeout=5))

        # Önbellekte zaten olan aralık: indirme sürerken beklemeden dönmeli.
        started = time.monotonic()
        df = self._load(self.end - timedelta(days=50), self.end)
        elapsed = time.monotonic() - started

        self.provider.gate.set()
        deepening.join(timeout=10)

        self.assertFalse(df.empty)
        self.assertLess(elapsed, 2.0, "Kapsanan okuma süren indirmeyi bekledi")
        # Okuma sağlayıcıya gitmedi; yalnızca derinleştirme gitti.
        self.assertEqual(len(self.provider.calls), 1)

    def test_concurrent_identical_downloads_fetch_once(self):
        """Aynı öneki isteyen iki istek: ikincisi ilkinin sonucunu kullanır."""
        self._load(self.end - timedelta(days=100), self.end)
        self.provider.calls.clear()

        self.provider.gate.clear()
        self.provider.entered.clear()
        results: list[pd.DataFrame] = []

        def deepen():
            results.append(self._load(self.end - timedelta(days=300), self.end))

        first = threading.Thread(target=deepen)
        first.start()
        self.assertTrue(self.provider.entered.wait(timeout=5))
        second = threading.Thread(target=deepen)
        second.start()
        time.sleep(0.2)
        self.provider.gate.set()
        first.join(timeout=10)
        second.join(timeout=10)

        self.assertEqual(len(self.provider.calls), 1, self.provider.calls)
        self.assertEqual(len(results), 2)
        self.assertEqual(len(results[0]), len(results[1]))
        self.assertEqual(len(results[0]), 301)

    def test_merge_keeps_piece_written_during_download(self):
        """İndirme sürerken yazılan parça birleştirmede kaybolmamalı."""
        self._load(self.end - timedelta(days=100), self.end)

        self.provider.gate.clear()
        self.provider.entered.clear()
        deepening = threading.Thread(
            target=self._load, args=(self.end - timedelta(days=300), self.end)
        )
        deepening.start()
        self.assertTrue(self.provider.entered.wait(timeout=5))

        # İndirme sürerken önbelleğe daha yeni bir mum yazılır (ör. kuyruk
        # tazelemesi). Bunu loader'ın kendi yazma yolunu taklit ederek yapıyoruz.
        cache_path = self.loader._get_cache_path("binance", "TEST", "1d")
        key = ("binance", "TEST", "1d")
        with self.loader._get_file_lock(cache_path):
            current, _ = self.loader._read_cached_frame(cache_path, key, "binance", "1d")
            extra = _daily(self.end + timedelta(days=1), self.end + timedelta(days=1))
            merged = self.loader._normalize_cached_frame(
                pd.concat([current, extra], ignore_index=True), "binance", "1d"
            )
            merged.to_parquet(cache_path, index=False)

        self.provider.gate.set()
        deepening.join(timeout=10)

        df = self._load(self.end - timedelta(days=300), self.end + timedelta(days=1))
        self.assertEqual(df["timestamp"].max(), pd.Timestamp(self.end + timedelta(days=1)))
        self.assertEqual(df["timestamp"].min(), pd.Timestamp(self.end - timedelta(days=300)))


if __name__ == "__main__":
    unittest.main()
