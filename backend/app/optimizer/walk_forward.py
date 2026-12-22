"""
Yürüyen pencere (walk-forward) testi.

Tek bir eğitim/test bölmesi şansa açıktır: test dilimi stratejiye uygun bir
döneme denk gelmiş olabilir. Burada aynı iş art arda yapılır:

    [--- eğitim 1 ---][test 1]
              [--- eğitim 2 ---][test 2]
                        [--- eğitim 3 ---][test 3]

Her adımda ayar yalnızca o adımın eğitiminden seçilir ve hemen ardından gelen,
hiç görülmemiş dilimde kullanılır. Test dilimleri bitişiktir ve çakışmaz; uç uca
eklenince "ayarları düzenli aralıklarla yeniden seçseydim ne olurdu" sorusunun
cevabı çıkar.
"""

from __future__ import annotations

from typing import Mapping, Optional, Sequence

from app.engines.strategy_engine import StrategyEngine
from app.optimizer.parameter_search import (
    MIN_SEGMENT_BARS,
    SearchContext,
    account_metrics,
    combinations,
    max_warmup,
    measure,
    score_all,
    summarize,
)
from app.optimizer.tunables import Number, apply_values

MIN_FOLDS = 3
MAX_FOLDS = 8
# Kombinasyon × adım tavanı: bir iş dakikalarca işlemci tutmasın.
MAX_EVALUATIONS = 1600


def fold_bounds(length: int, warmup: int, folds: int, train_ratio: float) -> list[tuple[int, int, int]]:
    """Her adımın `(eğitim başı, test başı, test sonu)` indeksleri (son hariç)."""
    usable = max(length - warmup, 0)
    # train = test × r/(1−r) ve train + folds × test = usable
    test = int(usable / (train_ratio / (1.0 - train_ratio) + folds))
    train = usable - folds * test
    if test < MIN_SEGMENT_BARS or train < MIN_SEGMENT_BARS:
        raise ValueError(
            f"Veri yetersiz: {folds} adım için dilim başına {test} mum düşüyor (en az {MIN_SEGMENT_BARS}). "
            "Daha fazla mum seçin ya da adım sayısını azaltın."
        )
    return [
        (warmup + i * test, warmup + i * test + train, warmup + (i + 1) * test + train)
        for i in range(folds)
    ]


def check_size(combination_count: int, folds: int) -> None:
    if not MIN_FOLDS <= folds <= MAX_FOLDS:
        raise ValueError(f"Adım sayısı {MIN_FOLDS}–{MAX_FOLDS} arasında olmalı")
    if combination_count * folds > MAX_EVALUATIONS:
        raise ValueError(
            f"{combination_count} kombinasyon × {folds} adım çok fazla (en fazla {MAX_EVALUATIONS} deneme). "
            "Aralığı daraltın ya da adımı büyütün."
        )


def _efficiency(folds: Sequence[dict]) -> Optional[float]:
    """Mum başına test getirisi / mum başına eğitim getirisi (yalnızca seçim yapılan adımlar).

    1'e yakınsa eğitimde görülen getiri sürmüş, 0'a yakınsa buharlaşmış demektir.
    """
    picked = [f for f in folds if f["values"] is not None]
    if not picked:
        return None
    train_rate = sum(f["train"]["return_pct"] / f["train_bars"] for f in picked) / len(picked)
    test_rate = sum(f["test"]["return_pct"] / f["test_bars"] for f in picked) / len(picked)
    return test_rate / train_rate if train_rate > 0 else None


def run_walk_forward(
    strategy: dict,
    axes: Mapping[str, Sequence[Number]],
    ctx: SearchContext,
    folds: int = 5,
    train_ratio: float = 0.7,
) -> dict:
    combos = combinations(axes)
    check_size(len(combos), folds)
    strategies = [apply_values(strategy, values) for values in combos]
    warmup = max_warmup([strategy, *strategies])
    bounds = fold_bounds(len(ctx.df), warmup, folds, train_ratio)
    stamps = ctx.df["timestamp"]

    rows, chosen_trades, fixed_trades = [], [], []
    for train_start, test_start, test_end in bounds:
        scored = score_all(ctx, combos, strategies, train_start, test_start)
        eligible = [i for i, row in enumerate(scored) if row["score"] is not None]
        best = max(eligible, key=lambda i: scored[i]["score"]) if eligible else None

        fixed_metrics, trades = measure(ctx, strategy, test_start, test_end)
        fixed_trades.extend(trades)
        row = {
            "train_period": [stamps.iloc[train_start].isoformat(), stamps.iloc[test_start - 1].isoformat()],
            "test_period": [stamps.iloc[test_start].isoformat(), stamps.iloc[test_end - 1].isoformat()],
            "train_bars": test_start - train_start,
            "test_bars": test_end - test_start,
            "values": None, "train": None, "test": None,
            "baseline_test": fixed_metrics,
        }
        # Yeterli işlem üreten ayar yoksa o dilimde nakitte beklenir.
        if best is not None:
            row["values"], row["train"] = combos[best], scored[best]["train"]
            row["test"], trades = measure(ctx, strategies[best], test_start, test_end)
            chosen_trades.extend(trades)
        rows.append(row)
        ctx.on_step()

    first, last = bounds[0][1], bounds[-1][2]
    hold = StrategyEngine.buy_and_hold(ctx.df.iloc[first:last])["return_pct"]
    performance = account_metrics(ctx, chosen_trades)
    traded = [f for f in rows if f["test"] is not None]
    return {
        "folds": rows,
        "combined": summarize(performance, hold),
        "equity_curve": performance["equity_curve"],
        "baseline_combined": summarize(account_metrics(ctx, fixed_trades), hold),
        "efficiency": _efficiency(rows),
        "profitable_folds": sum(1 for f in traded if f["test"]["return_pct"] > 0),
        "test_period": [stamps.iloc[first].isoformat(), stamps.iloc[last - 1].isoformat()],
    }


def walk_forward_steps(combination_count: int, folds: int) -> int:
    return (combination_count + 1) * folds
