"""
Hazır strateji şablonları.

Boş bir editörden başlamak öğrenme eşiğini gereksiz yükseltiyor: kullanıcı
hem DSL'i hem de hangi kuralın anlamlı olduğunu aynı anda çözmek zorunda
kalıyor. Buradaki şablonlar çalışır birer başlangıç noktasıdır; kopyalanıp
düzenlenmeleri beklenir.

Şablonlar KOD DEĞİL VERİDİR (RULES.md #4): her biri düz bir kural ağacı
sözlüğüdür, `strategies.rules` kolonuna olduğu gibi yazılabilir. Yeni şablon
eklemek bu listeye bir sözlük eklemektir.

Hepsi `validate_strategy` ile doğrulanabilir olmalıdır; `test_templates.py`
bunu her şablon için kontrol eder.
"""

from __future__ import annotations

from typing import Any

# Gerçekçi varsayılan maliyet: Binance spot taker ≈ 10 bps, üstüne bir miktar
# slipaj. Sıfır bırakmak şablonu "her zaman kârlı" gösterirdi.
_DEFAULT_COMMISSION_BPS = 10.0
_DEFAULT_SLIPPAGE_BPS = 5.0


def _base(**overrides: Any) -> dict:
    """Ortak alanları taşıyan şablon iskeleti."""
    template = {
        "parameters": [],
        "entry_rules": {"logic": "AND", "conditions": []},
        "exit_rules": {"logic": "AND", "conditions": []},
        "timeframe_filters": [],
        "allow_short": False,
        "take_profit_pct": None,
        "stop_loss_pct": None,
        "bar_delay": 1,
        "commission_bps": _DEFAULT_COMMISSION_BPS,
        "slippage_bps": _DEFAULT_SLIPPAGE_BPS,
    }
    template.update(overrides)
    return template


def _indicator(name: str, period: Any, **extra: Any) -> dict:
    return {"type": "indicator", "name": name, "period": period, **extra}


def _price(field: str = "close", **extra: Any) -> dict:
    return {"type": "price", "field": field, **extra}


def _value(value: Any) -> dict:
    return {"type": "value", "value": value}


def _atr_below(anchor: dict, mult: Any) -> dict:
    """anchor - mult x ATR(14): oynaklığa göre uyarlanan iz süren stop seviyesi."""
    return {
        "type": "expr", "op": "-",
        "left": anchor,
        "right": {"type": "expr", "op": "*", "left": _value(mult), "right": _indicator("ATR", 14)},
    }


def _atr_above(anchor: dict, mult: Any, offset: int = 0) -> dict:
    """anchor + mult x ATR(14) — Keltner üst kanalı. offset > 0 ise N bar öncesi."""
    expr = {
        "type": "expr", "op": "+",
        "left": anchor,
        "right": {"type": "expr", "op": "*", "left": _value(mult), "right": _indicator("ATR", 14)},
    }
    if offset:
        expr["offset"] = offset
    return expr


# Önerilen şablonların "evidence" alanındaki sayılar, 13 sembolde (BTC, ETH, SOL,
# BNB, XRP; QQQ, AAPL, NVDA, MSFT; THYAO, ASELS, GARAN, AKBNK) 1h ve 4h için
# platformun sakladığı en uzun geçmişte, uygulamanın kendi motoruyla ve
# varsayılan maliyetle (10 bps komisyon + 5 bps slipaj, her bacak) yapılan
# 26 testin medyanıdır. Parametreler optimize EDİLMEDİ; komşu ayarlar da
# kârlı çıktı (ör. chandelier ATR x2 / x3 / x4 hepsi pozitif). Geçmiş getiri
# gelecek getirinin garantisi değildir.


STRATEGY_TEMPLATES: list[dict] = [
    {
        "key": "ema_cross",
        "name": "EMA Kesişimi (Golden Cross)",
        "description": (
            "Hızlı EMA yavaş EMA'yı yukarı kestiğinde alır, aşağı kestiğinde satar. "
            "Trend takibinin en klasik biçimi; yatay piyasada çok sinyal üretir."
        ),
        "strategy": _base(
            parameters=[
                {"name": "fast", "type": "int", "default": 20, "min": 2, "max": 100,
                 "description": "Hızlı EMA periyodu"},
                {"name": "slow", "type": "int", "default": 50, "min": 5, "max": 300,
                 "description": "Yavaş EMA periyodu"},
            ],
            entry_rules={"logic": "AND", "conditions": [{
                "left": _indicator("EMA", "$fast"),
                "operator": "cross_above",
                "right": _indicator("EMA", "$slow"),
            }]},
            exit_rules={"logic": "AND", "conditions": [{
                "left": _indicator("EMA", "$fast"),
                "operator": "cross_below",
                "right": _indicator("EMA", "$slow"),
            }]},
        ),
    },
    {
        "key": "rsi_reversal",
        "name": "RSI Aşırı Satım Dönüşü",
        "description": (
            "RSI aşırı satım bölgesinden yukarı çıkınca alır, aşırı alıma girince satar. "
            "Ortalamaya dönüş mantığı; güçlü trendlerde erken çıkış yapar."
        ),
        "strategy": _base(
            parameters=[
                {"name": "rsi_period", "type": "int", "default": 14, "min": 2, "max": 50},
                {"name": "oversold", "type": "int", "default": 30, "min": 5, "max": 45},
                {"name": "overbought", "type": "int", "default": 70, "min": 55, "max": 95},
            ],
            entry_rules={"logic": "AND", "conditions": [{
                "left": _indicator("RSI", "$rsi_period"),
                "operator": "cross_above",
                "right": _value("$oversold"),
            }]},
            exit_rules={"logic": "AND", "conditions": [{
                "left": _indicator("RSI", "$rsi_period"),
                "operator": "cross_below",
                "right": _value("$overbought"),
            }]},
            stop_loss_pct=3.0,
        ),
    },
    {
        "key": "trend_filtered_rsi",
        "name": "Trend Filtreli RSI",
        "description": (
            "Yalnızca fiyat EMA200'ün üstündeyken RSI dönüşü alır. Ortalamaya dönüşü "
            "trend yönüyle sınırlamak, düşen piyasada bıçak yakalamayı azaltır."
        ),
        "strategy": _base(
            parameters=[
                {"name": "rsi_period", "type": "int", "default": 14, "min": 2, "max": 50},
                {"name": "trend_period", "type": "int", "default": 200, "min": 20, "max": 400},
            ],
            entry_rules={"logic": "AND", "conditions": [
                {
                    "left": _indicator("RSI", "$rsi_period"),
                    "operator": "cross_above",
                    "right": _value(35),
                },
                {
                    "left": _price("close"),
                    "operator": ">",
                    "right": _indicator("EMA", "$trend_period"),
                },
            ]},
            exit_rules={"logic": "OR", "conditions": [
                {
                    "left": _indicator("RSI", "$rsi_period"),
                    "operator": "cross_below",
                    "right": _value(70),
                },
                {
                    "left": _price("close"),
                    "operator": "<",
                    "right": _indicator("EMA", "$trend_period"),
                },
            ]},
            stop_loss_pct=4.0,
        ),
    },
    {
        "key": "macd_momentum",
        "name": "MACD Momentum",
        "description": (
            "MACD sinyal çizgisini yukarı kestiğinde alır, aşağı kestiğinde satar. "
            "Momentum dönüşlerini EMA kesişiminden daha erken yakalar."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [{
                "left": _indicator("MACD", 12, field="MACD"),
                "operator": "cross_above",
                "right": _indicator("MACD", 12, field="MACD_signal"),
            }]},
            exit_rules={"logic": "AND", "conditions": [{
                "left": _indicator("MACD", 12, field="MACD"),
                "operator": "cross_below",
                "right": _indicator("MACD", 12, field="MACD_signal"),
            }]},
        ),
    },
    {
        "key": "atr_trailing",
        "name": "ATR Tabanlı Çıkış",
        "description": (
            "EMA kesişimiyle girer, fiyat son kapanışın ATR katı altına düşünce çıkar. "
            "Sabit yüzde yerine oynaklığa göre uyarlanan stop — aritmetik operand örneği."
        ),
        "strategy": _base(
            parameters=[
                {"name": "atr_mult", "type": "float", "default": 2.0, "min": 0.5, "max": 6.0,
                 "description": "Stop mesafesi = ATR x bu katsayı"},
            ],
            entry_rules={"logic": "AND", "conditions": [{
                "left": _indicator("EMA", 20),
                "operator": "cross_above",
                "right": _indicator("EMA", 50),
            }]},
            exit_rules={"logic": "AND", "conditions": [{
                "left": _price("close"),
                "operator": "<",
                # close(1 bar önce) - atr_mult * ATR(14)
                "right": {
                    "type": "expr",
                    "op": "-",
                    "left": _price("close", offset=1),
                    "right": {
                        "type": "expr",
                        "op": "*",
                        "left": _value("$atr_mult"),
                        "right": _indicator("ATR", 14),
                    },
                },
            }]},
        ),
    },
    {
        "key": "breakout_or_pullback",
        "name": "Kırılım veya Geri Çekilme",
        "description": (
            "İki ayrı giriş senaryosu: ya Bollinger üst bandı kırılır ya da yükseliş "
            "trendinde RSI geri çekilmesi biter. İç içe grup (parantezli kural) örneği."
        ),
        "strategy": _base(
            entry_rules={"logic": "OR", "conditions": [
                # (Kırılım) fiyat üst bandın üstüne çıktı VE ADX güçlü trend diyor
                {"logic": "AND", "conditions": [
                    {
                        "left": _price("close"),
                        "operator": "cross_above",
                        "right": _indicator("BollingerBands", 20, field="BB_upper"),
                    },
                    {
                        "left": _indicator("ADX", 14, field="ADX"),
                        "operator": ">",
                        "right": _value(25),
                    },
                ]},
                # (Geri çekilme) trend yukarı VE RSI dipten dönüyor
                {"logic": "AND", "conditions": [
                    {
                        "left": _price("close"),
                        "operator": ">",
                        "right": _indicator("EMA", 200),
                    },
                    {
                        "left": _indicator("RSI", 14),
                        "operator": "cross_above",
                        "right": _value(40),
                    },
                ]},
            ]},
            exit_rules={"logic": "AND", "conditions": [{
                "left": _indicator("RSI", 14),
                "operator": "cross_below",
                "right": _value(65),
            }]},
            take_profit_pct=8.0,
            stop_loss_pct=4.0,
        ),
    },
    # ─── Önerilenler (gerçek veride maliyet sonrası kârlı) ──────────────
    {
        "key": "golden_chandelier",
        "name": "Golden Cross + Chandelier Stop",
        "description": (
            "SMA50 SMA200'ü yukarı kesince ya da yükseliş rejiminde fiyat SMA50'yi geri "
            "alınca girer; death cross'u beklemez, fiyat SMA50 - 3xATR altına düşünce "
            "çıkar. Golden cross'un girişini oynaklığa uyarlanan bir çıkışla birleştirir."
        ),
        "recommended": True,
        "evidence": "Backtest: medyan +%60 · 26 testin 18'i kârlı · kâr faktörü 1,86",
        "strategy": _base(
            parameters=[
                {"name": "atr_mult", "type": "float", "default": 3.0, "min": 1.0, "max": 6.0,
                 "description": "Stop mesafesi = SMA50 - ATR x bu katsayı"},
            ],
            entry_rules={"logic": "AND", "conditions": [{"logic": "OR", "conditions": [
                {"left": _indicator("SMA", 50), "operator": "cross_above",
                 "right": _indicator("SMA", 200)},
                {"logic": "AND", "conditions": [
                    {"left": _indicator("SMA", 50), "operator": ">", "right": _indicator("SMA", 200)},
                    {"left": _price("close"), "operator": "cross_above", "right": _indicator("SMA", 50)},
                ]},
            ]}]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "<",
                 "right": _atr_below(_indicator("SMA", 50), "$atr_mult")},
            ]},
            stop_loss_pct=10.0,
        ),
    },
    {
        "key": "macd0_chandelier",
        "name": "MACD Sıfır Girişi + Chandelier Stop",
        "description": (
            "Fiyat EMA200 üstündeyken MACD sıfırın üstüne çıkınca alır; fiyat SMA50 - "
            "3xATR altına düşünce çıkar. Erken giriş, geniş çıkış: kriptoda en iyi "
            "sonucu veren kombinasyon."
        ),
        "recommended": True,
        "evidence": "Backtest: medyan +%37 · 26 testin 19'u kârlı · kripto medyanı +%23",
        "strategy": _base(
            parameters=[
                {"name": "atr_mult", "type": "float", "default": 3.0, "min": 1.0, "max": 6.0,
                 "description": "Stop mesafesi = SMA50 - ATR x bu katsayı"},
            ],
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("MACD", 12, field="MACD"), "operator": "cross_above",
                 "right": _value(0)},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 200)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "<",
                 "right": _atr_below(_indicator("SMA", 50), "$atr_mult")},
            ]},
            stop_loss_pct=8.0,
        ),
    },
    {
        "key": "turtle_20_10",
        "name": "Kaplumbağa Kırılımı 20/10",
        "description": (
            "Fiyat SMA200 üstündeyken kapanış son 20 mumun her birinin zirvesini aşınca "
            "alır; son 10 mumun her birinin dibinin altına inince çıkar. Efsanevi "
            "Turtle kuralının trend filtreli, tek yönlü hali."
        ),
        "recommended": True,
        "evidence": "Backtest: medyan +%31 · 26 testin 17'si kârlı · 4h medyanı +%47",
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": ">", "right": _indicator("SMA", 200)},
                *[{"left": _price("close"), "operator": ">", "right": _price("high", offset=k)}
                  for k in range(1, 21)],
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "<", "right": _price("low", offset=k)}
                for k in range(1, 11)
            ]},
            stop_loss_pct=8.0,
        ),
    },
    {
        "key": "squeeze_breakout",
        "name": "Sıkışma Kırılımı (Bollinger / Keltner)",
        "description": (
            "Bir önceki mumda Bollinger bantları Keltner kanalının içindeyken (sıkışma) "
            "kapanış üst Bollinger bandını kırar ve fiyat EMA200 üstündeyse alır; EMA20 "
            "altına inince çıkar. Sessizlikten patlayan hareketi hedefler."
        ),
        "recommended": True,
        "evidence": "Backtest: medyan +%9 · 26 testin 18'i kârlı · en düşük düşüş (%22)",
        "strategy": _base(
            parameters=[
                {"name": "kc_mult", "type": "float", "default": 1.5, "min": 1.0, "max": 3.0,
                 "description": "Keltner kanal genişliği (ATR katı)"},
            ],
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("BollingerBands", 20, field="BB_upper", offset=1),
                 "operator": "<",
                 "right": _atr_above(_indicator("EMA", 20), "$kc_mult", offset=1)},
                {"left": _price("close"), "operator": "cross_above",
                 "right": _indicator("BollingerBands", 20, field="BB_upper")},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 200)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_below", "right": _indicator("EMA", 20)},
            ]},
            stop_loss_pct=5.0,
        ),
    },
    {
        "key": "tsmom_120",
        "name": "Zaman Serisi Momentumu (120 bar)",
        "description": (
            "Kapanış 120 mum önceki kapanışın üstüne çıkar ve fiyat SMA200 üstündeyse "
            "alır; 120 mum öncesinin altına düşünce çıkar. Akademik trend takibi "
            "literatürünün (TSMOM) sade hali; 4h'de güçlü, 1h'de zayıf."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_above",
                 "right": _price("close", offset=120)},
                {"left": _price("close"), "operator": ">", "right": _indicator("SMA", 200)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_below",
                 "right": _price("close", offset=120)},
            ]},
            stop_loss_pct=10.0,
        ),
    },
    # ─── Trend takibi ─────────────────────────────────────────────────────
    {
        "key": "golden_cross_50_200",
        "recommended": True,
        "evidence": "Backtest: medyan +%45 · 26 testin 19'u kârlı · kâr faktörü 2,27",
        "name": "SMA 50/200 Golden Cross",
        "description": (
            "SMA50, SMA200'ü yukarı kesince alır, aşağı kesince (death cross) satar. "
            "Az ama uzun işlem; büyük trendleri yakalar, dönüşlerde geç kalır."
        ),
        "strategy": _base(
            parameters=[
                {"name": "fast", "type": "int", "default": 50, "min": 10, "max": 150},
                {"name": "slow", "type": "int", "default": 200, "min": 100, "max": 400},
            ],
            entry_rules={"logic": "AND", "conditions": [{
                "left": _indicator("SMA", "$fast"),
                "operator": "cross_above",
                "right": _indicator("SMA", "$slow"),
            }]},
            exit_rules={"logic": "AND", "conditions": [{
                "left": _indicator("SMA", "$fast"),
                "operator": "cross_below",
                "right": _indicator("SMA", "$slow"),
            }]},
        ),
    },
    {
        "key": "triple_ema_stack",
        "name": "Üçlü EMA Dizilimi (9/21/55)",
        "description": (
            "EMA9, EMA21'i yukarı kestiğinde ve fiyat EMA55 üstündeyken alır; EMA9 "
            "EMA21'in altına inince çıkar. Ana trend filtresiyle hızlı kesişim."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("EMA", 9), "operator": "cross_above",
                 "right": _indicator("EMA", 21)},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 55)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _indicator("EMA", 9), "operator": "cross_below",
                 "right": _indicator("EMA", 21)},
            ]},
            stop_loss_pct=6.0,
        ),
    },
    {
        "key": "ema_pullback_trend",
        "name": "Trendde EMA20 Geri Çekilmesi",
        "description": (
            "Fiyat EMA200 üstünde ve EMA50 yükselirken, EMA20'ye geri çekilip tekrar "
            "üstüne kapattığında alır; EMA50 altına kapanışta çıkar."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 200)},
                {"left": _indicator("EMA", 50), "operator": "rising", "right": _value(5)},
                {"left": _price("close"), "operator": "cross_above", "right": _indicator("EMA", 20)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_below", "right": _indicator("EMA", 50)},
            ]},
            stop_loss_pct=5.0,
        ),
    },
    {
        "key": "macd_zero_trend",
        "recommended": True,
        "evidence": "Backtest: medyan +%33 · 26 testin 18'i kârlı · düşüşte al-tut'u yendi",
        "name": "MACD Sıfır Çizgisi + EMA200",
        "description": (
            "MACD sıfırın üstüne çıktığında ve fiyat EMA200 üstündeyken alır, MACD "
            "sıfırın altına inince çıkar. Sinyal çizgisi kesişiminden daha seçici."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("MACD", 12, field="MACD"), "operator": "cross_above",
                 "right": _value(0)},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 200)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _indicator("MACD", 12, field="MACD"), "operator": "cross_below",
                 "right": _value(0)},
            ]},
            stop_loss_pct=6.0,
        ),
    },
    # ─── Kırılım ──────────────────────────────────────────────────────────
    {
        "key": "keltner_breakout",
        "name": "ATR Kanal Kırılımı (Keltner)",
        "description": (
            "Kapanış EMA20 + 2xATR üst kanalını yukarı kırınca alır, EMA20'nin altına "
            "inince çıkar. Oynaklık genişlemesiyle başlayan hareketleri hedefler."
        ),
        "strategy": _base(
            parameters=[
                {"name": "atr_mult", "type": "float", "default": 2.0, "min": 0.5, "max": 5.0},
            ],
            entry_rules={"logic": "AND", "conditions": [{
                "left": _price("close"),
                "operator": "cross_above",
                "right": {
                    "type": "expr", "op": "+",
                    "left": _indicator("EMA", 20),
                    "right": {"type": "expr", "op": "*",
                              "left": _value("$atr_mult"),
                              "right": _indicator("ATR", 14)},
                },
            }]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_below", "right": _indicator("EMA", 20)},
            ]},
            stop_loss_pct=5.0,
        ),
    },
    {
        "key": "bb_volume_breakout",
        "name": "Hacim Onaylı Bollinger Kırılımı",
        "description": (
            "Fiyat Bollinger üst bandını kırarken hacim 20 bar ortalamasının 1,5 katını "
            "aşarsa alır; orta banda dönüşte çıkar. Hacimsiz kırılımları eler."
        ),
        "strategy": _base(
            parameters=[
                {"name": "vol_mult", "type": "float", "default": 1.5, "min": 1.0, "max": 4.0},
            ],
            entry_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_above",
                 "right": _indicator("BollingerBands", 20, field="BB_upper")},
                {"left": _price("volume"), "operator": ">",
                 "right": {"type": "expr", "op": "*",
                           "left": _value("$vol_mult"),
                           "right": _indicator("VolumeMA", 20)}},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_below",
                 "right": _indicator("BollingerBands", 20, field="BB_middle")},
            ]},
            stop_loss_pct=4.0,
        ),
    },
    {
        "key": "rsi_momentum_60",
        "name": "RSI 60 Momentum Kırılımı",
        "description": (
            "RSI 60'ın üstüne çıktığında ve fiyat EMA50 üstündeyken alır; RSI 45'in "
            "altına düşünce çıkar. RSI'ı aşırılık değil momentum rejimi olarak okur."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("RSI", 14), "operator": "cross_above", "right": _value(60)},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 50)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _indicator("RSI", 14), "operator": "cross_below", "right": _value(45)},
            ]},
            stop_loss_pct=5.0,
        ),
    },
    # ─── Ortalamaya dönüş ─────────────────────────────────────────────────
    {
        "key": "bb_reversion_trend",
        "name": "Bollinger Alt Bant Dönüşü (Trend Filtreli)",
        "description": (
            "Fiyat EMA200 üstündeyken Bollinger alt bandının altından içeri döndüğünde "
            "alır, orta bandı geçince kâr alır. Klasik bant dönüşü + trend filtresi."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_above",
                 "right": _indicator("BollingerBands", 20, field="BB_lower")},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 200)},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_above",
                 "right": _indicator("BollingerBands", 20, field="BB_middle")},
            ]},
            stop_loss_pct=4.0,
        ),
    },
    {
        "key": "stoch_trend_dip",
        "name": "Stokastik Dip (Trend Filtreli)",
        "description": (
            "Fiyat EMA200 üstündeyken %K, %D'yi 20'nin altında yukarı keserse alır; "
            "%K 80 üstünde %D'nin altına inince çıkar."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("Stochastic", 14, field="STOCH_K"), "operator": "cross_above",
                 "right": _indicator("Stochastic", 14, field="STOCH_D")},
                {"left": _indicator("Stochastic", 14, field="STOCH_K"), "operator": "<",
                 "right": _value(25)},
                {"left": _price("close"), "operator": ">", "right": _indicator("EMA", 200)},
            ]},
            # Yalnızca "80 üstünde kesişim" beklemek, kesişim daha aşağıda olursa
            # pozisyonu stop'a kadar açık bırakıyordu; trend kırılımı da çıkış.
            exit_rules={"logic": "OR", "conditions": [
                {"logic": "AND", "conditions": [
                    {"left": _indicator("Stochastic", 14, field="STOCH_K"),
                     "operator": "cross_below",
                     "right": _indicator("Stochastic", 14, field="STOCH_D")},
                    {"left": _indicator("Stochastic", 14, field="STOCH_K"), "operator": ">",
                     "right": _value(75)},
                ]},
                {"left": _price("close"), "operator": "cross_below",
                 "right": _indicator("EMA", 200)},
            ]},
            stop_loss_pct=4.0,
        ),
    },
    # ─── Mum formasyonları ───────────────────────────────────────────────
    {
        "key": "hammer_lower_band",
        "name": "Alt Bantta Çekiç",
        "description": (
            "Bollinger alt bandının altına sarkan bir çekiç mumu oluşursa alır; orta "
            "bant veya %5 kâr / %3 zarar ile çıkar. Kapitülasyon dönüşü arar."
        ),
        "strategy": _base(
            entry_rules={"logic": "AND", "conditions": [
                {"left": _indicator("Hammer", 1), "operator": ">", "right": _value(0)},
                {"left": _price("low"), "operator": "<",
                 "right": _indicator("BollingerBands", 20, field="BB_lower")},
            ]},
            exit_rules={"logic": "AND", "conditions": [
                {"left": _price("close"), "operator": "cross_above",
                 "right": _indicator("BollingerBands", 20, field="BB_middle")},
            ]},
            take_profit_pct=5.0,
            stop_loss_pct=3.0,
        ),
    },
]


def list_templates() -> list[dict]:
    """Şablonların arayüz için özet listesi (kural ağacı dahil)."""
    return [dict(template) for template in STRATEGY_TEMPLATES]


def default_templates() -> list[dict]:
    """Yeni kullanıcının hesabına otomatik eklenen (önerilen) şablonlar."""
    return [dict(template) for template in STRATEGY_TEMPLATES if template.get("recommended")]


def get_template(key: str) -> dict | None:
    """Anahtarına göre tek bir şablon."""
    for template in STRATEGY_TEMPLATES:
        if template["key"] == key:
            return dict(template)
    return None
