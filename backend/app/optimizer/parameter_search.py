"""
Parametre taraması (ızgara araması).

RULES.md §23: "en iyi" değer, test edilen dönemin dışındaki veriyle seçilemez.
Bu yüzden veri zamanda ikiye bölünür:

    [ ısınma | ------- EĞİTİM ------- | --- TEST --- ]

Bütün kombinasyonlar yalnızca EĞİTİM diliminde yarışır ve sıralama yalnızca
oradan gelir. Motora eğitimde test mumları hiç VERİLMEZ (çerçeve kesilir), yani
sızıntı bir kural değil, imkânsızlıktır. TEST dilimi sadece önde gelenlerin
"görmediği veride ne yaptığını" gösterir; sıralamayı değiştirmez.
"""

from __future__ import annotations

import itertools
import math
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional, Sequence

import pandas as pd

from app.engines.execution import PositionSizing, simulate_account
from app.engines.strategy_engine import DEFAULT_STARTING_BALANCE, StrategyEngine
from app.optimizer.tunables import Number, apply_values, list_tunables
from app.reports.performance_report import calculate_performance
from app.rules.engine import RuleEngine

MAX_TUNABLES = 3
MAX_COMBINATIONS = 400
# Test diliminde de ölçülen, eğitimde en iyi kombinasyon sayısı.
VALIDATED_TOP = 15
# Eğitim ve test dilimlerinin her birinde bulunması gereken asgari mum.
MIN_SEGMENT_BARS = 50

# Ölçütler. `return_dd`'de paydanın tabanı 1 puan: neredeyse hiç düşüş yaşamamış
# birkaç işlemlik bir kombinasyon sonsuza giden bir oranla başa geçmesin.
OBJECTIVES: dict[str, Callable[[dict], Optional[float]]] = {
    "return_dd": lambda m: m["return_pct"] / max(m["max_drawdown_pct"] or 0.0, 1.0),
    "return": lambda m: m["return_pct"],
    "sharpe": lambda m: m["sharpe_ratio"],
}


class OptimizationCancelled(Exception):
    """Kullanıcı taramayı durdurdu."""


@dataclass
class SearchContext:
    """Bir taramanın veri ve hesap ayarları (bütün kombinasyonlarda aynı)."""

    df: pd.DataFrame
    multi_tf_data: Optional[dict[str, pd.DataFrame]] = None
    allow_short: Optional[bool] = None
    starting_balance: float = DEFAULT_STARTING_BALANCE
    sizing: Optional[PositionSizing] = None
    objective: str = "return_dd"
    min_trades: int = 10
    # Her değerlendirmeden sonra çağrılır; iptalde OptimizationCancelled fırlatabilir.
    on_step: Callable[[], None] = lambda: None


def _axis(spec: Mapping[str, Any], tunable: Mapping[str, Any]) -> list[Number]:
    """Tek bir ayarın deneneceği değerler (iki uç dahil)."""
    label = tunable["label"]
    low, high, step = (float(spec[k]) for k in ("min", "max", "step"))
    if not all(math.isfinite(v) for v in (low, high, step)):
        raise ValueError(f"{label}: aralık sayısal olmalı")
    if step <= 0:
        raise ValueError(f"{label}: adım sıfırdan büyük olmalı")
    if high < low:
        raise ValueError(f"{label}: en yüksek değer en düşükten küçük olamaz")
    # Sınır dışı değer motorda sessizce sınıra ÇEKİLİR: tabloda "EMA 600"
    # yazarken aslında 500 denenmiş olurdu.
    if tunable["min"] is not None and low < tunable["min"]:
        raise ValueError(f"{label}: en düşük değer {tunable['min']} olabilir")
    if tunable["max"] is not None and high > tunable["max"]:
        raise ValueError(f"{label}: en yüksek değer {tunable['max']} olabilir")

    count = int(math.floor((high - low) / step + 1e-9)) + 1
    if count > MAX_COMBINATIONS:
        raise ValueError(f"{label}: çok fazla adım ({count}); en fazla {MAX_COMBINATIONS}")
    values = [low + i * step for i in range(count)]
    if tunable["integer"]:
        return list(dict.fromkeys(int(round(v)) for v in values))
    return list(dict.fromkeys(round(v, 8) for v in values))


def build_grid(strategy: Mapping[str, Any], ranges: Mapping[str, Mapping[str, Any]]) -> dict[str, list[Number]]:
    """İstek aralıklarını doğrular ve eksen eksen değer listelerine çevirir."""
    if not ranges:
        raise ValueError("En az bir ayar seçin")
    if len(ranges) > MAX_TUNABLES:
        raise ValueError(f"Aynı anda en fazla {MAX_TUNABLES} ayar taranabilir")

    known = {t["key"]: t for t in list_tunables(strategy)}
    unknown = sorted(set(ranges) - set(known))
    if unknown:
        raise ValueError("Stratejide böyle bir ayar yok: " + ", ".join(unknown))

    axes = {key: _axis(spec, known[key]) for key, spec in ranges.items()}
    total = math.prod(len(values) for values in axes.values())
    if total > MAX_COMBINATIONS:
        raise ValueError(f"{total} kombinasyon çok fazla; en fazla {MAX_COMBINATIONS}. Adımı büyütün.")
    if total < 2:
        raise ValueError("Taranacak en az iki değer olmalı")
    return axes


def combinations(axes: Mapping[str, Sequence[Number]]) -> list[dict[str, Number]]:
    keys = list(axes)
    return [dict(zip(keys, values)) for values in itertools.product(*axes.values())]


def max_warmup(strategies: Sequence[dict]) -> int:
    """Bütün kombinasyonların ORTAK ısınması.

    Her biri kendi ısınmasından başlasaydı kısa periyotlular daha uzun bir
    dönemde yarışırdı ve skorlar kıyaslanamazdı.
    """
    return max(RuleEngine._get_warmup_period(s, RuleEngine._resolve_params(s, None)) for s in strategies)


def evaluate_slice(ctx: SearchContext, strategy: dict, start: int, stop: int) -> dict:
    """`[start, stop)` mumlarını değerlendirir; `stop` ve sonrası motora hiç verilmez."""
    stamps = ctx.df["timestamp"]
    multi_tf = ctx.multi_tf_data
    if multi_tf and stop < len(ctx.df):
        cutoff = stamps.iloc[stop]
        multi_tf = {tf: frame[frame["timestamp"] < cutoff].reset_index(drop=True) for tf, frame in multi_tf.items()}
    return StrategyEngine().evaluate(
        strategy=strategy,
        df=ctx.df.iloc[:stop],
        multi_tf_data=multi_tf or None,
        allow_short=ctx.allow_short,
        starting_balance=ctx.starting_balance,
        sizing=ctx.sizing,
        eval_start=stamps.iloc[start],
    )


def segment_trades(ctx: SearchContext, result: dict, stop: int) -> list[dict]:
    """Dilimin işlemleri; sonunda AÇIK kalan pozisyon son kapanıştan kapatılır.

    Tekli test açık pozisyonu metriklere katmaz. Burada katmak zorunlu: aksi
    halde "zarardakini hiç kapatma" yönündeki ayarlar yalnızca kazançlarını
    gösterip sıralamanın başına geçerdi.
    """
    trades = StrategyEngine._closed_positions(result["signals"])
    still_open = result["open_position"]
    if still_open:
        trades.append({
            "side": still_open["side"].lower(),
            "entry_price": still_open["entry_price"],
            "exit_price": still_open["last_price"],
            "stop_price": still_open["stop_price"],
            "pnl_percent": still_open["unrealized_pnl_percent"],
            "entry_timestamp": still_open["entry_timestamp"],
            "exit_timestamp": int(ctx.df["timestamp"].iloc[stop - 1].timestamp()),
        })
    return trades


def account_metrics(ctx: SearchContext, trades: Sequence[Mapping[str, Any]]) -> dict:
    """İşlem listesinin nakit simülasyonu — tekli testle aynı rapor fonksiyonu."""
    account = simulate_account(trades, starting_balance=ctx.starting_balance, sizing=ctx.sizing or PositionSizing())
    return calculate_performance(account["trades"], starting_balance=ctx.starting_balance)


def summarize(perf: dict, buy_and_hold_pct: Optional[float]) -> dict:
    """Performans raporunun tabloda gösterilen kısmı."""
    return {
        "return_pct": perf["net_profit_pct"],
        "max_drawdown_pct": perf["max_drawdown_pct"] or 0.0,
        "sharpe_ratio": perf["sharpe_ratio"],
        "profit_factor": perf["profit_factor"],
        "win_rate": perf["win_rate"],
        "trades": perf["total_trades"],
        "buy_and_hold_pct": buy_and_hold_pct,
    }


def measure(ctx: SearchContext, strategy: dict, start: int, stop: int) -> tuple[dict, list[dict]]:
    """Dilimdeki metrikler ve onları üreten işlemler."""
    result = evaluate_slice(ctx, strategy, start, stop)
    trades = segment_trades(ctx, result, stop)
    return summarize(account_metrics(ctx, trades), result["buy_and_hold"]["return_pct"]), trades


def score(metrics: dict, objective: str, min_trades: int) -> Optional[float]:
    """Sıralama puanı. Yetersiz işlemde `None`: üç işlemlik şans, strateji değildir."""
    if metrics["trades"] < min_trades or metrics["return_pct"] is None:
        return None
    return OBJECTIVES[objective](metrics)


def score_all(
    ctx: SearchContext, combos: Sequence[dict], strategies: Sequence[dict], start: int, stop: int
) -> list[dict]:
    """Her kombinasyonu aynı dilimde ölçer; giriş sırası korunur."""
    rows = []
    for values, strategy in zip(combos, strategies):
        metrics, _ = measure(ctx, strategy, start, stop)
        rows.append({"values": values, "train": metrics, "score": score(metrics, ctx.objective, ctx.min_trades)})
        ctx.on_step()
    return rows


def _neighbour_score(best: dict, rows: Sequence[dict], axes: Mapping[str, Sequence[Number]]) -> Optional[float]:
    """En iyinin ızgaradaki bitişik komşularının ortalama puanı.

    Tek başına sivrilen bir tepe gürültüdür: ayar bir adım kayınca sonuç
    çöküyorsa gelecekte de çöker. Geçersiz komşu (yetersiz işlem) 0 sayılır.
    """
    position = {key: values.index(best["values"][key]) for key, values in axes.items()}
    scores = []
    for row in rows:
        distance = sum(abs(axes[key].index(row["values"][key]) - at) for key, at in position.items())
        if distance == 1:
            scores.append(row["score"] or 0.0)
    return sum(scores) / len(scores) if scores else None


def _verdict(best: dict, train_bars: int, test_bars: int) -> str:
    """Seçilen kombinasyon görmediği veride ayakta kaldı mı?"""
    train, test = best["train"], best["test"]
    # Seçildiği dönemde bile kâr etmeyen ayarın testteki kârı şanstır.
    if train["return_pct"] <= 0:
        return "unprofitable"
    if test["trades"] == 0:
        return "no_trades"
    if test["return_pct"] <= 0:
        return "failed"
    if test["return_pct"] / test_bars < train["return_pct"] / train_bars * 0.5:
        return "weakened"
    return "held"


def split_index(length: int, warmup: int, train_ratio: float) -> int:
    """Test diliminin ilk mumu; dilimlerden biri çok kısaysa ValueError."""
    usable = length - warmup
    split = warmup + int(usable * train_ratio)
    if split - warmup < MIN_SEGMENT_BARS or length - split < MIN_SEGMENT_BARS:
        raise ValueError(
            f"Veri yetersiz: ısınma payından sonra {max(usable, 0)} mum kalıyor. "
            "Daha fazla mum seçin ya da periyotları küçültün."
        )
    return split


def run_search(
    strategy: dict, axes: Mapping[str, Sequence[Number]], ctx: SearchContext, train_ratio: float = 0.7
) -> dict:
    """Izgarayı eğitimde tarar, önde gelenleri ve mevcut ayarı testte doğrular."""
    combos = combinations(axes)
    strategies = [apply_values(strategy, values) for values in combos]
    warmup = max_warmup([strategy, *strategies])
    split = split_index(len(ctx.df), warmup, train_ratio)
    length = len(ctx.df)

    rows = score_all(ctx, combos, strategies, warmup, split)
    ranked = sorted(
        (i for i, row in enumerate(rows) if row["score"] is not None),
        key=lambda i: rows[i]["score"], reverse=True,
    )
    top = []
    for i in ranked[:VALIDATED_TOP]:
        rows[i]["test"], _ = measure(ctx, strategies[i], split, length)
        top.append(rows[i])
        ctx.on_step()

    baseline_train, _ = measure(ctx, strategy, warmup, split)
    baseline = {
        "train": baseline_train,
        "test": measure(ctx, strategy, split, length)[0],
        "score": score(baseline_train, ctx.objective, ctx.min_trades),
    }
    ctx.on_step()

    stamps = ctx.df["timestamp"]
    best = top[0] if top else None
    return {
        "axes": {key: list(values) for key, values in axes.items()},
        "objective": ctx.objective,
        "min_trades": ctx.min_trades,
        "cells": [{"values": r["values"], "score": r["score"], "return_pct": r["train"]["return_pct"],
                   "trades": r["train"]["trades"]} for r in rows],
        "top": top,
        "baseline": baseline,
        "neighbour_score": _neighbour_score(best, rows, axes) if best else None,
        "verdict": _verdict(best, split - warmup, length - split) if best else None,
        "train_period": [stamps.iloc[warmup].isoformat(), stamps.iloc[split - 1].isoformat()],
        "test_period": [stamps.iloc[split].isoformat(), stamps.iloc[length - 1].isoformat()],
        "train_bars": split - warmup,
        "test_bars": length - split,
    }


def search_steps(combination_count: int) -> int:
    """İlerleme çubuğu için toplam adım (`on_step` en fazla bu kadar çağrılır)."""
    return combination_count + min(combination_count, VALIDATED_TOP) + 1
