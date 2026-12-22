"""
Strateji Değerlendirme Motoru.

Bir strateji sözlüğünü (kural ağacı) verilen mum verisi üzerinde çalıştırır:
rule engine koordinasyonu, nakit simülasyonu ve performans raporu, al-tut
kıyası, çoklu zaman dilimi verisi yükleme ve toplu tarama.

Veritabanına hiç dokunmaz — strateji sözlüğü dışarıdan verilir. Kayıt, okuma
ve test geçmişi `strategy_repository.py`'dadır.

İş mantığı burada, route dosyasına yazılmaz (RULES.md #9).
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Union

import pandas as pd

from app.data.loader import calendar_stretch, timeframe_delta
from app.engines.execution import (
    DEFAULT_MAX_CONCURRENT_POSITIONS,
    ExecutionCosts,
    PositionSizing,
    fill_price,
    net_pnl_percent,
    simulate_account,
    simulate_portfolio,
)
from app.reports.performance_report import calculate_performance, compound_return_pct
from app.rules.engine import RuleEngine
from app.rules.evaluator import iter_operands

logger = logging.getLogger(__name__)


# Nakit simülasyonunun varsayılan başlangıç bakiyesi. Manuel işlem günlüğü de
# aynı varsayılanı kullanıyor (journal/trade_journal.performance), böylece iki
# tarafın sonucu doğrudan karşılaştırılabilir.
DEFAULT_STARTING_BALANCE = 10_000.0


class MultiTimeframeDataError(RuntimeError):
    """Stratejinin ihtiyaç duyduğu bir üst zaman dilimi verisi yüklenemedi.

    Sessizce ana zaman dilimine düşmek yerine yükseltilir: eksik bir filtre,
    kullanıcının test ettiğini sandığı stratejiyi sessizce değiştirir.
    """


class StrategyEngine:
    """Strateji değerlendirme motoru (veritabanına dokunmaz)."""

    # ─── Değerlendirme ────────────────────────────────────────────────────
    #
    # Değerlendirme metotları veritabanına hiç dokunmaz: strateji sözlüğü
    # dışarıdan verilir. Bu sayede batch değerlendirme thread havuzunda
    # güvenle çalışır (SQLAlchemy oturumu thread'ler arasında paylaşılmaz).

    def evaluate(
        self,
        strategy: dict,
        df: pd.DataFrame,
        param_overrides: dict[str, Union[int, float]] | None = None,
        multi_tf_data: dict[str, pd.DataFrame] | None = None,
        allow_short: bool | None = None,
        starting_balance: float = DEFAULT_STARTING_BALANCE,
        sizing: PositionSizing | None = None,
        eval_start: datetime | None = None,
        eval_end: datetime | None = None,
    ) -> dict:
        """Stratejiyi verilen veri üzerinde değerlendirir.

        Yüzdesel sonuçların yanında NAKİT simülasyonu da yapılır: verilen
        başlangıç bakiyesi ve boyutlandırma kuralıyla işlemler sırayla
        uygulanır ve `performance` altında tam metrik seti döner (Sharpe,
        max drawdown, profit factor, expectancy, bakiye eğrisi).

        `eval_start`/`eval_end` verilirse değerlendirme YALNIZCA o tarih
        aralığında yapılır; `df` bundan daha geniş olabilir ve fazlası
        göstergelerin ısınması için kullanılır. Manuel oturum karşılaştırması
        (`/journal/sessions/{id}/compare`) buna muhtaç: ısınma payı için 300
        bar geriden veri yükleniyordu ama değerlendirme de o bardan başlıyordu,
        yani strateji manuel oturum başlamadan ~280 bar önce alım satım
        yapıyordu. "Aynı pencere" iddiası bu yüzden gerçek değildi.
        """
        if param_overrides is None:
            param_overrides = {}
        else:
            param_overrides = dict(param_overrides)

        if allow_short is not None:
            param_overrides["allow_short"] = allow_short

        start_index, end_index = self._window_bounds(df, strategy, param_overrides, eval_start, eval_end)

        signals = RuleEngine.evaluate_range(
            strategy=strategy,
            df=df,
            start_index=start_index,
            end_index=end_index,
            params=param_overrides,
            multi_tf_data=multi_tf_data,
        )

        # Al-tut kıyası ve "toplam bar" da DEĞERLENDİRİLEN aralığa aittir;
        # ısınma payı üzerinden hesaplanan bir kıyas farklı bir dönemi ölçerdi.
        scored_df = self._slice(df, start_index, end_index)

        buy_count = sum(1 for s in signals if s["signal"] == "BUY")
        sell_count = sum(1 for s in signals if s["signal"] == "SELL")

        trades = [s for s in signals if s.get("pnl_percent") is not None]
        total_trades = len(trades)
        winning_trades = sum(1 for s in trades if s["pnl_percent"] > 0)
        losing_trades = sum(1 for s in trades if s["pnl_percent"] < 0)
        win_rate = round((winning_trades / total_trades) * 100.0, 2) if total_trades > 0 else 0.0
        # Bileşik getiri (düz toplam değil): +%50 ardından -%50 gerçekte -%25'tir.
        total_pnl_percent = round(compound_return_pct([s["pnl_percent"] for s in trades]), 2)

        # ─── Nakit simülasyonu ve tam performans raporu ────────────────────
        #
        # `performance_report.py` Sharpe, max drawdown, profit factor,
        # expectancy ve bakiye eğrisini zaten hesaplıyordu ama YALNIZCA manuel
        # işlem günlüğü kullanıyordu; strateji testi kendi içinde win rate ve
        # toplam PnL hesaplayıp orada kalıyordu. İkisi artık aynı rapordan
        # geçiyor — böylece "elle şu sonucu aldım, strateji şunu alırdı"
        # karşılaştırması aynı ölçüyle yapılabiliyor (RULES.md #8).
        account = simulate_account(
            self._closed_positions(signals),
            starting_balance=starting_balance,
            sizing=sizing or PositionSizing(),
        )
        performance = calculate_performance(
            account["trades"], starting_balance=starting_balance
        )

        # Al-tut kiyasi: strateji bu donemde "hicbir sey yapmamaya" gore
        # deger uretti mi? Ayni maliyetler uygulanir ki karsilastirma adil olsun.
        costs = ExecutionCosts.from_strategy(strategy, param_overrides)
        benchmark = self.buy_and_hold(scored_df, costs)
        outperformance = (
            round(total_pnl_percent - benchmark["return_pct"], 2)
            if benchmark["return_pct"] is not None
            else None
        )

        return {
            "strategy_id": strategy.get("id", ""),
            "strategy_name": strategy.get("name", ""),
            # Degerlendirilen bar sayisi (isinma payi haric).
            "total_bars": len(scored_df),
            "signals": signals,
            "buy_count": buy_count,
            "sell_count": sell_count,
            "total_trades": total_trades,
            "winning_trades": winning_trades,
            "losing_trades": losing_trades,
            "win_rate": win_rate,
            "total_pnl_percent": total_pnl_percent,
            "performance": performance,
            "buy_and_hold": benchmark,
            # Pozitifse strateji al-tut'u yendi.
            "outperformance_pct": outperformance,
            # Aralık sonunda açık kalan pozisyon — metriklerin DIŞINDA, yalnızca
            # bilgi amaçlı (bkz. `_open_position`). None ise pozisyon nakitte.
            "open_position": self._open_position(signals, scored_df, costs),
        }

    @staticmethod
    def buy_and_hold(df: pd.DataFrame, costs: ExecutionCosts | None = None) -> dict:
        """Aynı dönemde "al ve tut" getirisi.

        Strateji sonucunu tek başına okumak yanıltıcıdır: aynı dönemde sembol
        %60 yükseldiyse %40 getiren bir strateji aslında kaybettirmiştir.
        Karşılaştırma, kullanıcıya "bu stratejiyi kurmaya değdi mi" sorusunun
        cevabını verir.

        Değerlendirilen aralığın ilk barının AÇILIŞINDAN alınıp son barın
        kapanışında satıldığı varsayılır; strateji tarafıyla aynı komisyon ve
        slipaj uygulanır ki karşılaştırma adil olsun.
        """
        empty = {"return_pct": None, "entry_price": None, "exit_price": None}
        if df is None or df.empty:
            return empty

        costs = costs or ExecutionCosts()
        open_col = next((c for c in df.columns if str(c).lower() == "open"), None)
        close_col = next((c for c in df.columns if str(c).lower() == "close"), None)
        if close_col is None:
            return empty

        raw_entry = float(df.iloc[0][open_col if open_col else close_col])
        raw_exit = float(df.iloc[-1][close_col])
        if raw_entry <= 0:
            return empty

        entry = fill_price(raw_entry, is_buy=True, costs=costs)
        exit_price = fill_price(raw_exit, is_buy=False, costs=costs)

        return {
            "return_pct": round(net_pnl_percent("long", entry, exit_price, costs), 2),
            "entry_price": entry,
            "exit_price": exit_price,
        }

    @staticmethod
    def _slice(df: pd.DataFrame, start_index: int | None, end_index: int | None) -> pd.DataFrame:
        """Değerlendirilen aralığın kendisi (ısınma payı hariç)."""
        if start_index is None and end_index is None:
            return df
        start = max(int(start_index or 0), 0)
        end = len(df) - 1 if end_index is None else min(int(end_index), len(df) - 1)
        if end < start:
            return df.iloc[0:0]
        return df.iloc[start : end + 1]

    @staticmethod
    def _window_bounds(
        df: pd.DataFrame,
        strategy: dict,
        param_overrides: dict,
        eval_start: datetime | None,
        eval_end: datetime | None,
    ) -> tuple[int | None, int | None]:
        """Tarih penceresini bar indekslerine çevirir.

        Pencere verilmemişse `(None, None)` döner ve `evaluate_range` her zamanki
        gibi ısınmadan başlayıp son bara kadar gider.

        Verilmişse başlangıç ISINMA ile birlikte alınır: pencerenin ilk barında
        gösterge henüz hazır değilse orada zaten sinyal üretilemez, ama başlangıcı
        ısınmanın gerisine çekmek stratejinin pencereden ÖNCE işlem açmasına yol
        açardı — karşılaştırmayı bozan hata tam olarak buydu.
        """
        if eval_start is None and eval_end is None:
            return None, None
        if "timestamp" not in df.columns or df.empty:
            return None, None

        # Sütun zaten tarihse çevirmeye çalışma: `to_datetime` önce tekrar eden
        # değer arıyor ve 10 bin barda değerlendirmenin dörtte birini harcıyordu.
        stamps = df["timestamp"]
        if not pd.api.types.is_datetime64_any_dtype(stamps):
            stamps = pd.to_datetime(stamps)

        start_index = 0
        if eval_start is not None:
            after = stamps[stamps >= pd.Timestamp(eval_start)]
            # Pencere verinin tamamen ilerisindeyse değerlendirilecek bar yok.
            start_index = int(after.index[0]) if not after.empty else len(df)

        end_index = len(df) - 1
        if eval_end is not None:
            before = stamps[stamps <= pd.Timestamp(eval_end)]
            end_index = int(before.index[-1]) if not before.empty else -1

        # Isınma tabanı: göstergeler hazır olmadan sinyal üretilemez.
        effective_params = RuleEngine._resolve_params(strategy, param_overrides)
        warmup = RuleEngine._get_warmup_period(strategy, effective_params)
        return max(start_index, warmup), end_index

    @staticmethod
    def _open_position(
        signals: list[dict],
        df: pd.DataFrame,
        costs: ExecutionCosts,
    ) -> dict | None:
        """Aralık sonunda hâlâ açık olan pozisyonu (varsa) tarif eder.

        Bu kayıt METRİKLERE GİRMEZ — kâr/zararı gerçekleşmemiştir ve kapanmamış
        bir işlemi kapanmış gibi saymak win rate'i de drawdown'ı da bozardı.
        Ama gösterilmemesi daha kötüydü: al-tut benzeri bir strateji "0 işlem,
        %0 getiri" olarak raporlanıyor, üstelik `outperformance_pct` onu
        al-tut'un yüzlerce puan gerisinde gösteriyordu.

        Gerçekleşmemiş kâr/zarar son barın KAPANIŞINA göre hesaplanır ve
        kapanmış işlemlerle aynı maliyet konvansiyonundan geçer (RULES.md #8),
        böylece "kapatsam ne olurdu" sorusunun cevabı olur.
        """
        marker = next((s for s in signals if s.get("position_open")), None)
        if marker is None or df is None or df.empty:
            return None

        close_col = next((c for c in df.columns if str(c).lower() == "close"), None)
        if close_col is None:
            return None

        side = str(marker["position_open"]).lower()
        entry_price = float(marker.get("price") or 0.0)
        if entry_price <= 0:
            return None

        # Kapanış fiyatına da çıkış slipajı uygulanır: gerçekten kapatılsaydı
        # ödenecek fiyat budur.
        last_close = float(df.iloc[-1][close_col])
        exit_price = fill_price(last_close, is_buy=(side == "short"), costs=costs)

        return {
            "side": side.upper(),
            "entry_price": entry_price,
            "entry_timestamp": marker.get("timestamp"),
            "stop_price": marker.get("opening_stop_price"),
            "entry_bar_index": marker.get("bar_index"),
            "last_price": last_close,
            # Maliyetler düşülmüş; kapatılsa elde kalacak yüzde.
            "unrealized_pnl_percent": round(
                net_pnl_percent(side, entry_price, exit_price, costs), 2
            ),
            "bars_held": max(len(df) - 1 - int(marker.get("bar_index") or 0), 0),
        }

    @staticmethod
    def _closed_positions(signals: list[dict]) -> list[dict]:
        """Sinyal listesinden KAPANMIŞ pozisyonları (giriş+çıkış) çıkarır.

        Rule engine sinyalleri tek tek yazar; kapanışı taşıyan kayıt hem
        `entry_price` hem `pnl_percent` içerir. Nakit simülasyonu için
        pozisyonun yönü de gerekir: `position_closed` alanı bunu söyler.
        """
        positions: list[dict] = []
        for signal in signals:
            if signal.get("pnl_percent") is None:
                continue
            positions.append({
                "side": str(signal.get("position_closed", "LONG")).lower(),
                "entry_price": signal.get("entry_price"),
                "exit_price": signal.get("price"),
                "stop_price": signal.get("stop_price"),
                # Maliyetler zaten düşülmüş; yeniden hesaplanmasın.
                "pnl_percent": signal.get("pnl_percent"),
                "entry_timestamp": signal.get("entry_timestamp"),
                "exit_timestamp": signal.get("timestamp"),
            })
        return positions

    @staticmethod
    def required_timeframes(strategy: dict) -> list[str]:
        """Stratejinin ana dilim dışında ihtiyaç duyduğu zaman dilimleri.

        Hem `timeframe_filters` hem de koşul operandlarındaki `timeframe`
        alanları taranır; sıra korunur, tekrar edilmez.
        """
        timeframes: list[str] = []

        def _add(tf) -> None:
            if tf and tf not in timeframes:
                timeframes.append(tf)

        for tf_filter in strategy.get("timeframe_filters", []):
            _add(tf_filter.get("timeframe"))

        groups = [strategy.get("entry_rules", {}), strategy.get("exit_rules", {})]
        groups.extend(strategy.get("timeframe_filters", []))
        for group in groups:
            # `iter_operands` alt grupları da gezer; iç içe bir grupta geçen
            # zaman dilimi aksi halde yüklenmeden kalır ve koşul NaN döner.
            for operand in iter_operands(group or {}):
                _add(operand.get("timeframe"))

        return timeframes

    @staticmethod
    def load_multi_tf_data(
        strategy: dict,
        provider: str,
        symbol: str,
        loader,
        start_dt,
        end_dt,
        param_overrides: dict | None = None,
    ) -> dict[str, pd.DataFrame]:
        """Stratejinin referans verdiği ek zaman dilimlerini yükler.

        Tekli test ve toplu tarama arasında tutarlı davranış için ortak
        yardımcıdır.

        Bir dilim yüklenemezse (sağlayıcı hatası ya da boş yanıt) hata
        YÜKSELTİLİR. Eskiden `except Exception: pass` ile yutuluyordu ve
        değerlendirme, filtre hiç yokmuş gibi devam ediyordu — kullanıcı
        istediğinden farklı bir stratejinin sonucunu görüyordu. Toplu taramada
        `evaluate_symbol` bunu yakalayıp ilgili sembolü hata olarak işaretler,
        tekli testte ise route 502'ye çevirir.
        """
        effective_params = RuleEngine._resolve_params(strategy, param_overrides)
        warmup_bars = RuleEngine._get_warmup_period(strategy, effective_params)
        multi_tf_data: dict[str, pd.DataFrame] = {}
        failures: list[str] = []

        for tf in StrategyEngine.required_timeframes(strategy):
            try:
                # Üst zaman dilimi yalnızca ana pencerenin başlangıcından
                # yüklenirse EMA200@4h gibi göstergeler hiçbir zaman ısınmaz.
                # Piyasa kapalı saatleri provider'a göre genişletilir; değerlendirme
                # yine yalnızca ana pencere içinde yapılır, lookahead oluşmaz.
                padded_bars = warmup_bars + 5
                tf_start = start_dt - timeframe_delta(tf) * int(
                    padded_bars * calendar_stretch(provider, tf)
                )
                tf_df = loader.load_data(
                    provider_name=provider,
                    symbol=symbol,
                    timeframe=tf,
                    start_time=tf_start,
                    end_time=end_dt,
                )
            except Exception as exc:
                logger.warning(
                    "Üst zaman dilimi verisi yüklenemedi (%s %s %s): %s",
                    provider,
                    symbol,
                    tf,
                    exc,
                    exc_info=True,
                )
                failures.append(tf)
                continue

            if tf_df is None or tf_df.empty:
                failures.append(tf)
                continue

            multi_tf_data[tf] = tf_df

        if failures:
            raise MultiTimeframeDataError(
                f"{symbol} için gereken üst zaman dilimi verisi yüklenemedi: "
                + ", ".join(failures)
            )

        return multi_tf_data

    def evaluate_symbol(
        self,
        strategy: dict,
        symbol: str,
        provider: str,
        timeframe: str,
        loader,
        start_dt,
        end_dt,
        limit_bars: int = 1000,
        param_overrides: dict | None = None,
        allow_short: bool | None = None,
        starting_balance: float = DEFAULT_STARTING_BALANCE,
        sizing: PositionSizing | None = None,
    ) -> dict:
        """Tek bir sembolü yükler ve değerlendirir (batch yardımcı fonksiyonu)."""
        try:
            df = loader.load_data(
                provider_name=provider,
                symbol=symbol,
                timeframe=timeframe,
                start_time=start_dt,
                end_time=end_dt,
            )
            if df.empty:
                return {
                    "symbol": symbol,
                    "error": "Veri bulunamadı",
                }

            if limit_bars > 0 and len(df) > limit_bars:
                df = df.tail(limit_bars).reset_index(drop=True)

            multi_tf_data = self.load_multi_tf_data(
                strategy=strategy,
                provider=provider,
                symbol=symbol,
                loader=loader,
                start_dt=start_dt,
                end_dt=end_dt,
                param_overrides=param_overrides,
            )

            res = self.evaluate(
                strategy=strategy,
                df=df,
                param_overrides=param_overrides,
                multi_tf_data=multi_tf_data if multi_tf_data else None,
                allow_short=allow_short,
                starting_balance=starting_balance,
                sizing=sizing,
            )

            last_sig = res["signals"][-1] if res["signals"] else None

            return {
                "symbol": symbol,
                "total_bars": res["total_bars"],
                "buy_count": res["buy_count"],
                "sell_count": res["sell_count"],
                "total_trades": res["total_trades"],
                "winning_trades": res["winning_trades"],
                "losing_trades": res["losing_trades"],
                "win_rate": res["win_rate"],
                "total_pnl_percent": res["total_pnl_percent"],
                "last_signal": last_sig["signal"] if last_sig else None,
                "last_signal_time": last_sig["timestamp"] if last_sig else None,
                # Taramada getiriyi tek basina gostermek yaniltici: ayni getiriyi
                # %60 dususle alan bir strateji ayni strateji degildir.
                "max_drawdown_pct": res["performance"].get("max_drawdown_pct"),
                "profit_factor": res["performance"].get("profit_factor"),
                "sharpe_ratio": res["performance"].get("sharpe_ratio"),
                "buy_and_hold_pct": res["buy_and_hold"].get("return_pct"),
                "outperformance_pct": res.get("outperformance_pct"),
                # Acik pozisyon metriklere girmez ama gizlenmez de: tarama
                # tablosunda "0 islem" satirinin sebebi bu olabilir.
                "open_side": (res.get("open_position") or {}).get("side"),
                "open_pnl_percent": (res.get("open_position") or {}).get(
                    "unrealized_pnl_percent"
                ),
                # Portfoy simulasyonu icin ham kapanmis pozisyonlar. Tarama
                # tablosuna gitmez (route ayikliyor), yalnizca sermaye
                # paylastirmali hesabin girdisidir.
                "closed_positions": self._closed_positions(res["signals"]),
                "open_position": res.get("open_position"),
                "error": None,
            }
        except Exception as e:
            return {
                "symbol": symbol,
                "error": str(e),
            }

    def evaluate_batch(
        self,
        strategy: dict,
        symbols: list[str],
        provider: str,
        timeframe: str,
        loader,
        start_dt,
        end_dt,
        limit_bars: int = 1000,
        param_overrides: dict | None = None,
        allow_short: bool | None = None,
        starting_balance: float = DEFAULT_STARTING_BALANCE,
        sizing: PositionSizing | None = None,
        max_workers: int = 10,
    ) -> list[dict]:
        """Tüm sembol grubunu paralel olarak değerlendirir."""
        from concurrent.futures import ThreadPoolExecutor

        results = []
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = [
                executor.submit(
                    self.evaluate_symbol,
                    strategy=strategy,
                    symbol=sym,
                    provider=provider,
                    timeframe=timeframe,
                    loader=loader,
                    start_dt=start_dt,
                    end_dt=end_dt,
                    limit_bars=limit_bars,
                    param_overrides=param_overrides,
                    allow_short=allow_short,
                    starting_balance=starting_balance,
                    sizing=sizing,
                )
                for sym in symbols
            ]

            for future in futures:
                try:
                    res = future.result()
                    results.append(res)
                except Exception as ex:
                    logger.warning("Toplu degerlendirme hatasi: %s", ex, exc_info=True)

        # PnL'e göre büyükten küçüğe sırala
        results.sort(
            key=lambda x: x.get("total_pnl_percent", 0.0) if x.get("error") is None else -99999,
            reverse=True,
        )
        return results


def portfolio_from_batch(
    batch_results: list[dict],
    starting_balance: float = DEFAULT_STARTING_BALANCE,
    sizing: PositionSizing | None = None,
    max_concurrent_positions: int = DEFAULT_MAX_CONCURRENT_POSITIONS,
) -> dict:
    """Toplu tarama sonucunu tek hesaplı bir portföy testine çevirir.

    Toplu tarama her sembolü BAĞIMSIZ test eder: her biri sanki tüm sermaye
    ona ayrılmış gibi hesaplanır. "10 sembolde %30 kazandım" bu yüzden
    yanıltıcıdır — gerçekte o pozisyonlar aynı parayı paylaşır ve bir kısmına
    hiç girilemez.

    Burada tüm sembollerin işlemleri tek bir bakiye üzerinde kronolojik olarak
    yürütülür ve sonuç `performance_report`'tan geçirilir; böylece portföy
    sonucu tekli test sonuçlarıyla aynı metriklerle okunur.
    """
    trades_by_symbol = {
        item["symbol"]: (item.get("closed_positions") or [])
        + ([item["open_position"]] if item.get("open_position") else [])
        for item in batch_results
        if item.get("error") is None and item.get("symbol")
    }

    result = simulate_portfolio(
        trades_by_symbol,
        starting_balance=starting_balance,
        sizing=sizing or PositionSizing(),
        max_concurrent_positions=max_concurrent_positions,
    )
    result["performance"] = calculate_performance(
        result["trades"], starting_balance=starting_balance
    )
    return result
