"""
Optimizasyon uçları (Faz 5): parametre taraması, yürüyen pencere, Monte Carlo.

Hesap `optimizer/` altındadır; burada yalnızca istek doğrulama, sahiplik, veri
yükleme ve iş başlatma vardır (RULES.md §9).
"""

from __future__ import annotations

import math

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.routes.strategy import get_owned_strategy, load_evaluation_data
from app.auth.dependencies import get_current_user
from app.core.errors import AppHTTPException
from app.core.security import RateLimiter
from app.database.models import User
from app.database.postgres import get_db
from app.engines.execution import PositionSizing
from app.engines.strategy_repository import StrategyRepository
from app.optimizer.jobs import Job, JobLimitError, jobs
from app.optimizer.monte_carlo import simulate
from app.optimizer.parameter_search import SearchContext, build_grid, run_search, search_steps
from app.optimizer.tunables import apply_values, list_tunables
from app.optimizer.walk_forward import check_size, run_walk_forward, walk_forward_steps
from app.rules.strategy_models import (
    ApplyTunablesRequest,
    MonteCarloRequest,
    OptimizeRequest,
    StrategyCreateRequest,
    StrategyUpdateRequest,
)
from app.rules.validation import StrategyValidationError

router = APIRouter(prefix="/optimizer", tags=["optimizer"])

_repo = StrategyRepository()
_run_rate_limiter = RateLimiter(
    max_requests=10, window_seconds=60,
    detail="Çok fazla optimizasyon başlatıldı. Lütfen biraz sonra tekrar deneyin.",
)
_monte_carlo_rate_limiter = RateLimiter(
    max_requests=30, window_seconds=60,
    detail="Çok fazla simülasyon isteği. Lütfen biraz sonra tekrar deneyin.",
)

# Ayarların yazıldığı alanlar; ad, komisyon, slipaj gibi geri kalanı değişmez.
_TUNED_FIELDS = (
    "parameters", "entry_rules", "exit_rules", "timeframe_filters", "take_profit_pct", "stop_loss_pct",
)
_COPIED_FIELDS = (*_TUNED_FIELDS, "description", "allow_short", "bar_delay", "commission_bps", "slippage_bps")


def _bad_request(exc: Exception) -> AppHTTPException:
    return AppHTTPException(400, str(exc), code="invalid_parameters", source="strategy", retryable=False)


def get_owned_job(job_id: str, current_user: User = Depends(get_current_user)) -> Job:
    """İşi yalnızca sahibine verir; başkasınınki 404'tür (varlığı sızdırılmaz)."""
    job = jobs.get(job_id, current_user.id)
    if job is None:
        raise HTTPException(status_code=404, detail="Optimizasyon bulunamadı ya da süresi doldu")
    return job


@router.get("/jobs/{job_id}")
def get_job(job: Job = Depends(get_owned_job)):
    """İlerleme; iş bittiyse sonuç da döner."""
    return job.public()


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job: Job = Depends(get_owned_job)):
    job.cancel.set()
    return {"message": "Optimizasyon durduruluyor", "job_id": job.id}


@router.post("/monte-carlo")
def monte_carlo(request: MonteCarloRequest, current_user: User = Depends(get_current_user)):
    """Bakiye eğrisindeki işlemleri yeniden örnekleyip getiri/düşüş dağılımı üretir."""
    _monte_carlo_rate_limiter.check(current_user.id)
    try:
        return simulate(request.balances)
    except ValueError as exc:
        raise _bad_request(exc) from exc


@router.get("/{strategy_id}/tunables")
def get_tunables(strategy: dict = Depends(get_owned_strategy)):
    """Stratejinin ayarlanabilir sayıları ve önerilen aralıkları."""
    return {"strategy_id": strategy["id"], "tunables": list_tunables(strategy)}


@router.post("/{strategy_id}/run", status_code=202)
def run_optimization(
    request: OptimizeRequest,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
):
    """Taramayı ya da yürüyen pencere testini arka planda başlatır."""
    _run_rate_limiter.check(current_user.id)
    try:
        axes = build_grid(strategy, {key: spec.model_dump() for key, spec in request.ranges.items()})
        count = math.prod(len(values) for values in axes.values())
        if request.method == "walk_forward":
            check_size(count, request.folds)
        # Isınma payı en uzun periyoda göre yüklenir.
        widest = apply_values(strategy, {key: max(values) for key, values in axes.items()})
    except ValueError as exc:
        raise _bad_request(exc) from exc

    df, multi_tf_data, warnings = load_evaluation_data(request, widest)

    def run(on_step):
        ctx = SearchContext(
            df=df, multi_tf_data=multi_tf_data or None, allow_short=request.allow_short,
            starting_balance=request.starting_balance, sizing=PositionSizing.from_dict(request.sizing),
            objective=request.objective, min_trades=request.min_trades, on_step=on_step,
        )
        if request.method == "walk_forward":
            return run_walk_forward(strategy, axes, ctx, folds=request.folds, train_ratio=request.train_ratio)
        return run_search(strategy, axes, ctx, train_ratio=request.train_ratio)

    steps = walk_forward_steps(count, request.folds) if request.method == "walk_forward" else search_steps(count)
    context = {
        "strategy_id": strategy["id"], "method": request.method, "symbol": request.symbol,
        "provider": request.provider, "timeframe": request.timeframe, "warnings": warnings,
        "labels": {t["key"]: t["label"] for t in list_tunables(strategy) if t["key"] in axes},
    }
    try:
        return jobs.start(current_user.id, steps, context, run).public()
    except JobLimitError as exc:
        raise AppHTTPException(
            409, str(exc), code="optimizer_busy", source="strategy", retryable=True,
        ) from exc


@router.post("/{strategy_id}/apply")
def apply_optimized(
    request: ApplyTunablesRequest,
    strategy: dict = Depends(get_owned_strategy),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Seçilen ayarları yeni bir kopyaya ya da mevcut stratejiye yazar."""
    integers = {t["key"] for t in list_tunables(strategy) if t["integer"]}
    values = {key: int(v) if key in integers and float(v).is_integer() else v for key, v in request.values.items()}
    try:
        tuned = apply_values(strategy, values)
        if request.as_copy:
            # Ad sınırı 100 karakter; ek her zaman görünür kalmalı.
            suffix = " (optimize)"
            payload = {key: tuned[key] for key in _COPIED_FIELDS if tuned.get(key) is not None}
            payload["name"] = str(strategy["name"])[: 100 - len(suffix)] + suffix
            saved = _repo.create_strategy(db, StrategyCreateRequest(**payload), user_id=current_user.id)
        else:
            payload = {key: tuned.get(key) for key in _TUNED_FIELDS}
            saved = _repo.update_strategy(db, strategy["id"], StrategyUpdateRequest(**payload), current_user.id)
    except StrategyValidationError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail={"message": "Strateji geçersiz", "errors": exc.errors}) from exc
    except ValueError as exc:
        db.rollback()
        raise _bad_request(exc) from exc
    if saved is None:
        raise HTTPException(status_code=404, detail="Strateji bulunamadı")
    return {"message": "Strateji kaydedildi", "strategy": saved}
