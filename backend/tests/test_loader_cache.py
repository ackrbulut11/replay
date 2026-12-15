"""
DataLoader onbellek/retention etkilesimi (unittest).

Buradaki asil regresyon: retention limiti onbellegi kirpiyor, kapsama
kontrolu ise kirpilmis baslangica bakiyordu. Talep retention'i astiginda
kosul HICBIR ZAMAN saglanamiyor ve her istek eksik oneki yeniden
indiriyordu (indir -> birlestir -> kirp -> yine eksik).

Testler aga cikmaz: sahte saglayici ve gecici bir storage dizini kullanilir.
"""

from __future__ import annotations

import shutil
import os
import tempfile
import unittest
import unittest.mock
from datetime import datetime, timedelta

import pandas as pd

from app.core.config import settings
from app.data.loader import DataLoader


class CountingProvider:
    """Istenen araligi gunluk mumlarla dolduran, cagri sayan sahte saglayici."""

    def __init__(self, history_start: datetime):
        self.history_start = history_start
        self.calls: list[tuple[datetime, datetime]] = []

    def fetch_ohlcv(self, symbol, timeframe, start_time, end_time):
        self.calls.append((start_time, end_time))
        start = max(start_time, self.history_start)

        rows = []
        cursor = start.replace(hour=0, minute=0, second=0, microsecond=0)
        while cursor <= end_time:
            rows.append({
                "timestamp": cursor, "open": 1.0, "high": 2.0,
                "low": 0.5, "close": 1.5, "volume": 10.0,
            })
            cursor += timedelta(days=1)
        return pd.DataFrame(rows)


class TestRetentionCacheCoverage(unittest.TestCase):
    RETENTION = 50

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp
        # Her zaman dilimi icin kucuk ve ongorulebilir bir retention.
        self.loader._retention_limit = lambda timeframe: self.RETENTION

        self.end = datetime(2024, 6, 1)
        # Saglayicinin gecmisi taleplerden cok daha uzun: kisitlayan tek sey
        # retention limitidir.
        self.provider = CountingProvider(history_start=datetime(2000, 1, 1))
        self.loader.providers["binance"] = self.provider

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _load(self, days: int):
        return self.loader.load_data(
            provider_name="binance", symbol="TEST", timeframe="1d",
            start_time=self.end - timedelta(days=days), end_time=self.end,
        )

    def test_cache_is_pruned_to_retention(self):
        df = self._load(days=400)
        self.assertLessEqual(len(df), self.RETENTION)

    def test_repeated_request_beyond_retention_does_not_refetch(self):
        """Asil regresyon: retention'i asan istek her seferinde yeniden indiriyordu."""
        self._load(days=400)
        calls_after_first = len(self.provider.calls)
        self.assertGreater(calls_after_first, 0)

        # Ayni (retention'i asan) istek tekrar: onbellek yeterli sayilmali.
        self._load(days=400)
        self.assertEqual(
            len(self.provider.calls), calls_after_first,
            "retention tavanindaki onbellek icin yeniden indirme yapildi",
        )

        # Ucuncu kez de sabit kalmali.
        self._load(days=400)
        self.assertEqual(len(self.provider.calls), calls_after_first)

    def test_request_within_cache_is_served_from_cache(self):
        self._load(days=400)
        calls = len(self.provider.calls)
        result = self._load(days=10)
        self.assertEqual(len(self.provider.calls), calls)
        self.assertFalse(result.empty)

    def test_result_is_clipped_to_requested_range(self):
        """Ilk (onbelleksiz) yol da istenen araliga kirpmali."""
        df = self._load(days=10)
        self.assertFalse(df.empty)
        self.assertGreaterEqual(df["timestamp"].min(), self.end - timedelta(days=10))
        self.assertLessEqual(df["timestamp"].max(), self.end)


class TestCachedFrameNormalization(unittest.TestCase):
    """load_data ve /window ayni parquet'ten AYNI mumlari uretmeli."""

    def setUp(self) -> None:
        self.loader = DataLoader()

    def test_daily_timestamps_are_normalized_and_deduped(self):
        raw = pd.DataFrame({
            "timestamp": [
                pd.Timestamp("2024-01-01 09:30"),
                pd.Timestamp("2024-01-01 17:00"),
                pd.Timestamp("2024-01-02 09:30"),
            ],
            "open": [1.0, 1.1, 1.2], "high": [2.0, 2.1, 2.2],
            "low": [0.5, 0.6, 0.7], "close": [1.5, 1.6, 1.7], "volume": [10.0, 11.0, 12.0],
        })
        out = self.loader._normalize_cached_frame(raw, "bist", "1d")
        self.assertEqual(len(out), 2)
        self.assertTrue((out["timestamp"] == out["timestamp"].dt.normalize()).all())
        self.assertAlmostEqual(float(out.iloc[0]["close"]), 1.6)

    def test_forex_zero_volume_is_synthesized(self):
        n = 20
        raw = pd.DataFrame({
            "timestamp": pd.date_range("2024-01-01", periods=n, freq="1D"),
            "open": [1.1] * n, "high": [1.2] * n, "low": [1.0] * n,
            "close": [1.15] * n, "volume": [0.0] * n,
        })
        out = self.loader._normalize_cached_frame(raw, "forex", "1d")
        self.assertGreater(out["volume"].sum(), 0.0)

    def test_non_forex_is_left_alone(self):
        n = 5
        raw = pd.DataFrame({
            "timestamp": pd.date_range("2024-01-01", periods=n, freq="1h"),
            "open": [1.0] * n, "high": [2.0] * n, "low": [0.5] * n,
            "close": [1.0] * n, "volume": [0.0] * n,
        })
        out = self.loader._normalize_cached_frame(raw, "binance", "1h")
        self.assertEqual(out["volume"].sum(), 0.0)

    def test_open_close_outside_range_widens_high_low(self):
        """Yahoo döviz günlüklerinde açılış/kapanış aralığın birkaç pip dışında
        kalabiliyor; eskiden bütün seri reddediliyor, EUR/USD hiç yüklenmiyordu."""
        raw = pd.DataFrame({
            "timestamp": pd.date_range("2024-12-18", periods=3, freq="1D"),
            "open": [1.0400, 1.035025, 1.139679],
            "high": [1.0450, 1.042220, 1.139640],   # 3. mum: açılış en yüksekten büyük
            "low": [1.0350, 1.035250, 1.134134],    # 2. mum: açılış en düşükten küçük
            "close": [1.0420, 1.035025, 1.139679],
            "volume": [1.0, 1.0, 1.0],
        })
        out = self.loader._normalize_cached_frame(raw, "forex", "1d")
        self.assertEqual(len(out), 3)
        self.assertAlmostEqual(float(out.iloc[1]["low"]), 1.035025)
        self.assertAlmostEqual(float(out.iloc[2]["high"]), 1.139679)
        # Tutarlı mum değişmez.
        self.assertAlmostEqual(float(out.iloc[0]["high"]), 1.0450)
        self.assertAlmostEqual(float(out.iloc[0]["low"]), 1.0350)
        self.assertTrue((out["high"] >= out[["open", "close", "low"]].max(axis=1)).all())
        self.assertTrue((out["low"] <= out[["open", "close", "high"]].min(axis=1)).all())

    def test_truly_broken_candles_are_still_rejected(self):
        base = {
            "timestamp": [pd.Timestamp("2024-01-01")],
            "open": [1.0], "high": [2.0], "low": [0.5], "close": [1.5], "volume": [1.0],
        }
        for column, value in (("high", 0.4), ("close", float("nan")),
                              ("low", -1.0), ("open", float("inf"))):
            with self.subTest(column=column, value=value):
                raw = pd.DataFrame({**base, column: [value]})
                with self.assertRaises(ValueError):
                    self.loader._normalize_cached_frame(raw, "binance", "1d")

    def test_input_frame_is_not_mutated(self):
        raw = pd.DataFrame({
            "timestamp": [pd.Timestamp("2024-01-01 09:30")],
            "open": [1.0], "high": [2.0], "low": [0.5], "close": [1.5], "volume": [10.0],
        })
        before = raw["timestamp"].iloc[0]
        self.loader._normalize_cached_frame(raw, "bist", "1d")
        self.assertEqual(raw["timestamp"].iloc[0], before)


class TestRetentionClampedRequest(unittest.TestCase):
    """
    Retention'in SAKLAYAMAYACAGI gecmis, saglayicidan hic ISTENMEMELI.

    Regresyon: /data'nin varsayilan araligi retention tavaninin cok
    ustundeydi (Binance 1dk: 182 gun = 262.080 mum, RETENTION_1M = 100.000).
    Fazlalik indiriliyor, birlestirmeden hemen sonra _prune_to_retention
    tarafindan siliniyordu — yani her soguk yukleme 160'tan fazla sayfayi
    bosuna cekiyordu.
    """

    RETENTION = 50

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp
        self.loader._retention_limit = lambda timeframe: self.RETENTION
        self.end = datetime(2024, 6, 1)
        self.provider = CountingProvider(history_start=datetime(2000, 1, 1))
        self.loader.providers["binance"] = self.provider

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_provider_is_not_asked_beyond_retention(self):
        self.loader.load_data(
            provider_name="binance", symbol="TEST", timeframe="1d",
            start_time=self.end - timedelta(days=400), end_time=self.end,
        )
        self.assertTrue(self.provider.calls)
        asked_start, _ = self.provider.calls[0]
        # Kripto icin takvim esneme katsayisi 1.0: tavan tam RETENTION gundur.
        self.assertGreaterEqual(
            asked_start, self.end - timedelta(days=self.RETENTION + 1),
            "retention'in saklayamayacagi gecmis saglayicidan istendi",
        )

    def test_request_within_retention_is_untouched(self):
        start = self.end - timedelta(days=10)
        self.loader.load_data(
            provider_name="binance", symbol="TEST", timeframe="1d",
            start_time=start, end_time=self.end,
        )
        self.assertEqual(self.provider.calls[0][0], start)

    def test_closed_market_stretch_widens_the_clamp(self):
        """
        Hisse senedinde 50 mum 50 TAKVIM gunu degildir; kirpma tavanin
        altina inmemeli, yoksa istenen mum sayisi hicbir zaman dolmaz.
        """
        crypto = self.loader._retention_clamped_start(
            "binance", "1d", self.end - timedelta(days=400), self.end
        )
        equity = self.loader._retention_clamped_start(
            "bist", "1d", self.end - timedelta(days=400), self.end
        )
        self.assertLess(equity, crypto)


if __name__ == "__main__":
    unittest.main()


class TestMemCacheEviction(unittest.TestCase):
    """Surec ici (RAM) mum onbellegi sinirsiz buyumez.

    Onbellek duz bir sozluktu ve HIC bosalmiyordu: yuklenen her sembol+zaman
    dilimi cercevesi RAM'de suresiz kaliyordu. 100 sembollu bir 15dk taramasi,
    sembol basina 100.000 satira (~5,6 MB) kadar cerceve tutabildigi icin tek
    basina yuzlerce MB demekti -- Render'in ucretsiz katmani 512 MB.
    """

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp
        self.loader._retention_limit = lambda timeframe: None
        self.end = datetime(2024, 6, 1)
        self.provider = CountingProvider(history_start=datetime(2000, 1, 1))
        self.loader.providers["binance"] = self.provider

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _load(self, symbol: str, days: int = 30):
        return self.loader.load_data(
            provider_name="binance", symbol=symbol, timeframe="1d",
            start_time=self.end - timedelta(days=days), end_time=self.end,
        )

    def _rows(self) -> int:
        return sum(len(df) for _, df in self.loader._mem_cache.values())

    def test_butce_asilinca_en_az_kullanilan_dusurulur(self):
        with unittest.mock.patch.object(settings, "MEM_CACHE_MAX_ROWS", 70):
            for symbol in ("AAA", "BBB", "CCC", "DDD"):
                self._load(symbol)
            # Her cerceve ~31 satir; 70 satirlik butce en fazla ikisini tutar.
            self.assertLessEqual(self._rows(), 70)
            self.assertLess(len(self.loader._mem_cache), 4)

    def test_en_son_kullanilan_kalir(self):
        with unittest.mock.patch.object(settings, "MEM_CACHE_MAX_ROWS", 70):
            self._load("AAA")
            self._load("BBB")
            # AAA'ya tekrar dokun: artik en yeni kullanilan o.
            self._load("AAA")
            self._load("CCC")
            keys = {key[1] for key in self.loader._mem_cache}
            self.assertIn("CCC", keys)
            self.assertNotIn("BBB", keys)

    def test_tek_buyuk_cerceve_onbellegi_ise_yaramaz_kilmaz(self):
        # Butcenin tamamindan buyuk tek bir cerceve konulur konulmaz
        # dusurulseydi onbellek hicbir zaman isabet etmezdi.
        with unittest.mock.patch.object(settings, "MEM_CACHE_MAX_ROWS", 5):
            self._load("AAA", days=100)
            self.assertEqual(len(self.loader._mem_cache), 1)

    def test_bayat_giris_dusurulur(self):
        self._load("AAA")
        key = ("binance", "AAA", "1d")
        self.assertIsNotNone(self.loader._mem_cache_get(key, self.loader._mem_cache[key][0]))
        # Dosya degismisse elimizdeki kopya bayattir.
        self.assertIsNone(self.loader._mem_cache_get(key, 99999.0))
        self.assertNotIn(key, self.loader._mem_cache)


class TestNormalizationIsConsistent(unittest.TestCase):
    """Ayni sembol ILK ve SONRAKI isteklerde ayni mumlari dondurmeli.

    _normalize_cached_frame yalnizca parquet'ten OKUMA yolunda uygulaniyordu;
    saglayicidan taze gelen veri ve birlestirilmis veri normalize edilmeden
    hem donduruluyor hem onbellege yaziliyordu. Yani forex open/hacim
    duzeltmesi ilk yuklemede uygulanmiyor, ikincisinde uygulaniyordu.
    """

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp
        self.loader._retention_limit = lambda timeframe: None
        self.end = datetime(2024, 6, 1)
        self.provider = CountingProvider(history_start=datetime(2000, 1, 1))
        self.loader.providers["forex"] = self.provider

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _load(self, days: int = 30):
        return self.loader.load_data(
            provider_name="forex", symbol="EURUSD", timeframe="1d",
            start_time=self.end - timedelta(days=days), end_time=self.end,
        )

    def test_ilk_ve_ikinci_yukleme_ayni_mumlari_dondurur(self):
        first = self._load()
        # RAM onbellegini bosalt: ikinci istek parquet'ten okusun.
        self.loader._mem_cache.clear()
        second = self._load()
        pd.testing.assert_frame_equal(first, second)

    def test_taze_veri_de_hacim_duzeltmesinden_gecer(self):
        # CountingProvider hacmi sabit 10 uretiyor; forex duzeltmesi
        # yalnizca hacim TAMAMEN sifirken devreye girer, o yuzden burada
        # beklenen sey hacmin DEGISMEMESI ama iki yolun ayni davranmasi.
        first = self._load()
        self.loader._mem_cache.clear()
        second = self._load()
        self.assertEqual(list(first["volume"]), list(second["volume"]))
        self.assertEqual(list(first["open"]), list(second["open"]))


class TestPerTimeframeRetention(unittest.TestCase):
    """Retention limiti ZAMAN DILIMI BASINA tanimlanir (RULES.md §24-27).

    Eskiden 1dk/5dk/15dk ayni limiti (100.000) paylasiyordu; 100.000 adet 15dk
    mumu ≈ 2,9 YIL demek, oysa §25 'son birkac ay' diyor.
    """

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_her_dilimin_kendi_limiti_var(self):
        limits = {tf: self.loader._retention_limit(tf) for tf in
                  ("1m", "5m", "15m", "1h", "4h", "1d", "1w", "1mo")}
        # Hicbiri bos degil
        self.assertTrue(all(v is not None for v in limits.values()), limits)
        # Cozunurluk arttikca saklanan gecmis KISALIR (§25).
        self.assertGreater(limits["1m"], limits["5m"])
        self.assertGreater(limits["5m"], limits["15m"])
        self.assertGreater(limits["1h"], limits["4h"])

    def test_15dk_artik_1dk_ile_ayni_limiti_paylasmaz(self):
        self.assertNotEqual(
            self.loader._retention_limit("15m"), self.loader._retention_limit("1m")
        )

    def test_haftalik_ve_aylik_gunluk_limitini_kullanir(self):
        daily = self.loader._retention_limit("1d")
        self.assertEqual(self.loader._retention_limit("1w"), daily)
        self.assertEqual(self.loader._retention_limit("1mo"), daily)

    def test_bilinmeyen_dilim_limitsizdir(self):
        self.assertIsNone(self.loader._retention_limit("3h"))


class TestCachePathSecurity(unittest.TestCase):
    """Sembol girdisi önbellek kökünden çıkamamalı ve Forex'i bozmamalı."""

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_forex_ayraci_dosya_adinda_kodlanir(self):
        path = self.loader._get_cache_path("forex", "EUR/USD", "1h")
        self.assertEqual(os.path.basename(path), "EUR%2FUSD_1h.parquet")
        self.assertEqual(
            os.path.commonpath(
                [os.path.realpath(path), os.path.realpath(os.path.join(self.tmp, "storage"))]
            ),
            os.path.realpath(os.path.join(self.tmp, "storage")),
        )

    def test_yol_gecisi_sembol_olarak_reddedilir(self):
        with self.assertRaises(ValueError):
            self.loader._get_cache_path("forex", "../../secret", "1h")


class BoundedProvider:
    """
    Geçmişi [history_start, history_end] ile sınırlı sahte sağlayıcı.

    `history_end` piyasanın son işlem gününü (ör. Cuma) taklit eder; sonrasında
    mum üretmez. `fail=True` iken ağ hatası fırlatır.
    """

    def __init__(self, history_start: datetime, history_end: datetime):
        self.history_start = history_start
        self.history_end = history_end
        self.calls: list[tuple[datetime, datetime]] = []
        self.fail = False

    def fetch_ohlcv(self, symbol, timeframe, start_time, end_time):
        self.calls.append((pd.Timestamp(start_time), pd.Timestamp(end_time)))
        if self.fail:
            raise ConnectionError("saglayici erisilemez")
        start = max(pd.Timestamp(start_time), pd.Timestamp(self.history_start)).normalize()
        end = min(pd.Timestamp(end_time), pd.Timestamp(self.history_end))
        rows = []
        cursor = start
        while cursor <= end:
            rows.append({
                "timestamp": cursor, "open": 1.0, "high": 2.0,
                "low": 0.5, "close": 1.5, "volume": 10.0,
            })
            cursor += timedelta(days=1)
        return pd.DataFrame(rows, columns=["timestamp", "open", "high", "low", "close", "volume"])


class TestProviderBoundaryMemory(unittest.TestCase):
    """
    Sağlayıcıdan "yeni mum yok" (kapalı piyasa) ya da "daha eski mum yok"
    (listelenme tarihi) cevabı alındıktan sonra aynı istek tekrar sağlayıcıya
    GİTMEMELİ. Eskiden ikisi de her istekte yeniden soruluyordu.
    """

    # 2026-12-11 Cuma; "şimdi" Cumartesi akşamı.
    FRIDAY = datetime(2026, 12, 11)
    NOW = datetime(2026, 12, 12, 19, 13)

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.loader = DataLoader()
        self.loader.project_root = self.tmp
        self.loader._retention_limit = lambda timeframe: None
        self.clock = [1000.0]
        self.loader._clock = lambda: self.clock[0]
        self.provider = BoundedProvider(datetime(2017, 8, 17), self.FRIDAY)
        self.loader.providers["binance"] = self.provider
        patcher = unittest.mock.patch("app.data.loader.utc_now", lambda: self.NOW)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def load(self, start: datetime, end: datetime | None = None):
        return self.loader.load_data(
            provider_name="binance", symbol="TEST", timeframe="1d",
            start_time=start, end_time=end or self.NOW,
        )

    def advance(self, seconds: float) -> None:
        self.clock[0] += seconds

    # ─── Kuyruk: kapalı piyasa ────────────────────────────────────────────

    def test_closed_market_tail_is_not_refetched_within_freshness_window(self):
        self.load(datetime(2026, 1, 1))
        calls = len(self.provider.calls)
        self.load(datetime(2026, 1, 1))
        self.load(datetime(2026, 1, 1))
        self.assertEqual(len(self.provider.calls), calls, "hafta sonu her istek sağlayıcıya gitti")

    def test_tail_is_checked_again_after_freshness_window(self):
        self.load(datetime(2026, 1, 1))
        calls = len(self.provider.calls)
        self.advance(301)
        self.load(datetime(2026, 1, 1))
        self.assertEqual(len(self.provider.calls), calls + 1)
        # Bu kontrol de hatırlanır.
        self.load(datetime(2026, 1, 1))
        self.assertEqual(len(self.provider.calls), calls + 1)

    def test_new_bar_after_window_is_picked_up(self):
        self.load(datetime(2026, 1, 1))
        self.provider.history_end = datetime(2026, 12, 14)  # Pazartesi açıldı
        self.NOW = datetime(2026, 12, 14, 12, 0)
        self.advance(301)
        df = self.load(datetime(2026, 1, 1))
        self.assertEqual(pd.Timestamp(df["timestamp"].max()), pd.Timestamp(2026, 12, 14))

    def test_failed_tail_check_is_retried_next_request(self):
        self.load(datetime(2026, 1, 1))
        self.advance(301)
        self.provider.fail = True
        self.load(datetime(2026, 1, 1))
        calls = len(self.provider.calls)
        self.provider.fail = False
        self.load(datetime(2026, 1, 1))
        self.assertEqual(len(self.provider.calls), calls + 1, "hatalı kontrol 'yapıldı' sayılmamalı")

    def test_request_ending_beyond_checked_range_is_fetched(self):
        self.load(datetime(2026, 1, 1))
        calls = len(self.provider.calls)
        self.load(datetime(2026, 1, 1), end=self.NOW + timedelta(days=2))
        self.assertEqual(len(self.provider.calls), calls + 1)

    def test_check_is_per_symbol(self):
        self.load(datetime(2026, 1, 1))
        calls = len(self.provider.calls)
        self.loader.load_data(
            provider_name="binance", symbol="OTHER", timeframe="1d",
            start_time=datetime(2026, 1, 1), end_time=self.NOW,
        )
        self.assertEqual(len(self.provider.calls), calls + 1)

    def test_tail_check_after_existing_cache_is_remembered(self):
        """Soğuk yükleme dışındaki yol: önbellek varken yapılan kuyruk kontrolü."""
        self.load(datetime(2026, 1, 1))
        self.loader._end_checks.clear()  # süreç yeniden başlamış gibi
        self.load(datetime(2026, 1, 1))
        calls = len(self.provider.calls)
        self.load(datetime(2026, 1, 1))
        self.assertEqual(len(self.provider.calls), calls)

    # ─── Önek: sağlayıcının geçmişi bitti ─────────────────────────────────

    def test_empty_prefix_is_not_reprobed(self):
        self.load(datetime(2016, 12, 14))  # soğuk: geçmiş 2017-08-17'de başlıyor
        self.load(datetime(2016, 12, 14))  # önek sorulur, boş döner
        calls = len(self.provider.calls)
        self.load(datetime(2016, 12, 14))
        self.load(datetime(2015, 1, 1))
        self.assertEqual(len(self.provider.calls), calls, "boş önek her istekte yeniden soruldu")

    def test_prefix_is_reprobed_after_ttl(self):
        self.load(datetime(2016, 12, 14))
        self.load(datetime(2016, 12, 14))
        calls = len(self.provider.calls)
        self.advance(DataLoader.START_FLOOR_TTL_SECONDS + 1)
        self.load(datetime(2016, 12, 14))
        prefix_calls = [c for c in self.provider.calls[calls:] if c[0] < pd.Timestamp(2017, 8, 17)]
        self.assertEqual(len(prefix_calls), 1)

    def test_failed_prefix_probe_is_not_remembered(self):
        self.load(datetime(2016, 12, 14))
        self.provider.fail = True
        self.load(datetime(2016, 12, 14))
        self.provider.fail = False
        calls = len(self.provider.calls)
        self.load(datetime(2016, 12, 14))
        prefix_calls = [c for c in self.provider.calls[calls:] if c[0] < pd.Timestamp(2017, 8, 17)]
        self.assertEqual(len(prefix_calls), 1)

    def test_partial_prefix_is_merged_and_not_treated_as_floor(self):
        # Önbellek 2020'den başlıyor, sağlayıcının 2017'den verisi var.
        self.load(datetime(2020, 1, 1))
        df = self.load(datetime(2016, 12, 14))
        self.assertEqual(pd.Timestamp(df["timestamp"].min()), pd.Timestamp(2017, 8, 17))
        self.assertNotIn(("binance", "TEST", "1d"), self.loader._start_floors)

    def test_floor_does_not_cover_a_cache_that_starts_later(self):
        """Önbellek sonradan budanıp daha geç başlıyorsa eski kayıt geçersizdir."""
        self.load(datetime(2017, 8, 17))
        key = ("binance", "TEST", "1d")
        self.loader._start_floors[key] = (self.clock[0], pd.Timestamp(2017, 1, 1))
        self.assertFalse(self.loader._known_start_floor(key, pd.Timestamp(2017, 8, 17)))
        self.loader._start_floors[key] = (self.clock[0], pd.Timestamp(2017, 8, 17))
        self.assertTrue(self.loader._known_start_floor(key, pd.Timestamp(2017, 8, 17)))

    def test_results_are_identical_with_and_without_memory(self):
        first = self.load(datetime(2016, 12, 14))
        self.load(datetime(2016, 12, 14))
        cached = self.load(datetime(2016, 12, 14))
        pd.testing.assert_frame_equal(
            first.reset_index(drop=True), cached.reset_index(drop=True)
        )
