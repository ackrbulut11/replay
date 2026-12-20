from abc import ABC, abstractmethod
from datetime import datetime
import pandas as pd


class SymbolNotFoundError(RuntimeError):
    """Sağlayıcı sembolün VAR OLMADIĞINI açıkça söyledi (geçici arıza değil).

    Ağ/erişim hatasından ayrı tutulur: o yeniden denenir ve yedek kaynağa
    düşer; bu ise kullanıcının girdisidir, yeniden denemek ya da yedeğe gitmek
    yalnızca süreyi uzatır. Ölçüm: Binance'te olmayan bir sembol, tüm yansılar
    × sayfa denemesi × KuCoin yedeği boyunca ~11 sn sürüp boş liste (200)
    dönüyordu. API katmanı bunu 404 ``symbol_not_found`` yapar.

    ``RuntimeError`` alt sınıfıdır: eskiden atılan RuntimeError'ı yakalayan
    kod değişmeden çalışır.
    """

# Aynı dönemin iki satırı arasında olabilecek en kısa aralığın altı. Haftalık
# mumlar tam 7, aylıklar 28–31 gün arayla etiketlenir; bundan yakın bir satır
# yeni bir dönem olamaz.
_MIN_PERIOD_GAP = {
    "1w": pd.Timedelta(days=6),
    "1mo": pd.Timedelta(days=27),
}


def drop_partial_period_rows(df: pd.DataFrame, timeframe: str) -> pd.DataFrame:
    """Haftalık/aylık seride dönem başı olmayan "son gün" satırlarını atar.

    Yahoo 1wk/1mo yanıtının sonuna, içinde bulunulan dönemin satırına EK
    olarak son işlem gününün kendi zaman damgasıyla bir satır daha koyuyor
    (ör. AAPL 1mo: 2026-12-01 ayın toplamı, 2026-12-18 yalnızca o günün
    OHLC'si). Grafikte bu, aylık serinin sonunda 1 günlük bir mum olarak
    görünüyordu; parquet'e yazıldığı için de sonraki güncellemelerde serinin
    ortasında birikiyordu. Dönemin gerçek satırı (önceki satır) korunur.

    Dönem başlangıcı takvimden hesaplanmaz, önceki satıra uzaklıkla bakılır:
    BIST mumları İstanbul gece yarısında açıldığı için UTC'de bir gün geriye
    (Pazar / ayın son günü) düşüyor; takvim anahtarı onları yanlış döneme atardı.
    """
    min_gap = _MIN_PERIOD_GAP.get(timeframe)
    if min_gap is None or len(df) < 2:
        return df
    timestamps = pd.to_datetime(df["timestamp"]).tolist()
    keep = [True]
    last_kept = timestamps[0]
    for ts in timestamps[1:]:
        if ts - last_kept < min_gap:
            keep.append(False)
        else:
            keep.append(True)
            last_kept = ts
    if all(keep):
        return df
    return df[keep].reset_index(drop=True)


class IDataProvider(ABC):
    @abstractmethod
    def fetch_ohlcv(
        self,
        symbol: str,
        timeframe: str,
        start_time: datetime,
        end_time: datetime,
        allow_gap_fill: bool = True,
    ) -> pd.DataFrame:
        """
        Fetch historical OHLCV data from the provider.

        Args:
            symbol (str): The market symbol (e.g., 'BTCUSDT', 'AAPL', 'THYAO').
            timeframe (str): The bar duration (e.g., '1m', '5m', '15m', '1h', '1d').
            start_time (datetime): The start date/time of the request.
            end_time (datetime): The end date/time of the request.
            allow_gap_fill (bool): Sağlayıcının kendi tavanının (ör. Yahoo intraday
                sınırı) gerisinde kalan kısmı ikincil bir kaynaktan (Twelve Data)
                doldurup doldurmayacağı. `DataLoader`nin replay pencere yolu
                (`_window_at`/`_earliest_window`) bunu bilerek False geçer: replay
                bir zaman dilimi ARASI geçişte yalnızca o dilimin KENDİ ulaşabildiği
                geçmişi göstermeli — ikincil kaynağa düşmek saniyeler süren bir
                gecikme demekti (bkz. RULES.md'deki performans notu yerine burada:
                ölçümde tek bir dolgu sayfası 10+ sn). `load_data` (normal /data
                yolu) varsayılanı (True) kullanmaya devam eder.

        Returns:
            pd.DataFrame: A DataFrame with the following columns:
                          - 'timestamp' (datetime64[ns])
                          - 'open' (float64)
                          - 'high' (float64)
                          - 'low' (float64)
                          - 'close' (float64)
                          - 'volume' (float64)
                          The index should be a clean numeric range (0..N).
        """
        pass
