"""
Optimizasyon işleri: arka planda çalışır, ilerlemesi sorulur, iptal edilebilir.

Tarama onlarca saniye sürebilir; istek içinde bekletmek proxy zaman aşımına
takılırdı. İşler BELLEKTE tutulur — sonuç tek bakışlık bir araştırma çıktısıdır,
kalıcı kayıt değil. Süreç yeniden başlarsa iş kaybolur ve arayüz "bulunamadı"
görüp yeniden başlatmayı önerir.

Aynı anda tek iş hesaplanır, diğerleri sırada bekler: motor saf Python'dur ve
GIL yüzünden iki iş yan yana koşunca ikisi de yavaşlar, canlı istekler de.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from app.optimizer.parameter_search import OptimizationCancelled

logger = logging.getLogger(__name__)

JOB_TTL_SECONDS = 30 * 60
MAX_RUNTIME_SECONDS = 15 * 60
MAX_WAITING_JOBS = 8
# Her denemeden sonra verilen nefes: aynı süreçteki API istekleri sıra bulsun.
_YIELD_SECONDS = 0.002

ACTIVE = ("queued", "running")


class JobLimitError(Exception):
    """Kullanıcının zaten bir işi var ya da sıra dolu."""


@dataclass
class Job:
    user_id: str
    context: dict[str, Any]
    total: int
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    status: str = "queued"  # queued | running | completed | failed | cancelled
    done: int = 0
    result: Optional[dict] = None
    error: Optional[str] = None
    cancel: threading.Event = field(default_factory=threading.Event)
    finished_at: Optional[float] = None

    def public(self) -> dict:
        return {
            "job_id": self.id, "status": self.status, "done": self.done, "total": self.total,
            "error": self.error, "result": self.result, **self.context,
        }


class JobRegistry:
    def __init__(self, time_fn: Callable[[], float] = time.monotonic) -> None:
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self._slot = threading.Semaphore(1)
        self._now = time_fn

    def _drop_expired(self) -> None:
        limit = self._now() - JOB_TTL_SECONDS
        for job_id in [j.id for j in self._jobs.values() if j.finished_at is not None and j.finished_at < limit]:
            del self._jobs[job_id]

    def start(
        self, user_id: str, total: int, context: dict[str, Any], run: Callable[[Callable[[], None]], dict]
    ) -> Job:
        """İşi sıraya koyar. `run`, her denemeden sonra çağıracağı bir geri çağrı alır."""
        with self._lock:
            self._drop_expired()
            active = [j for j in self._jobs.values() if j.status in ACTIVE]
            if any(j.user_id == user_id for j in active):
                raise JobLimitError("Zaten çalışan bir optimizasyonunuz var. Bitmesini bekleyin ya da durdurun.")
            if len(active) >= MAX_WAITING_JOBS:
                raise JobLimitError("Optimizasyon sırası dolu. Lütfen biraz sonra tekrar deneyin.")
            job = Job(user_id=user_id, context=context, total=total)
            self._jobs[job.id] = job
        # daemon: sunucu kapanırken süren iş kapanışı bekletmesin.
        threading.Thread(target=self._work, args=(job, run), name="optimizer", daemon=True).start()
        return job

    def _work(self, job: Job, run: Callable[[Callable[[], None]], dict]) -> None:
        with self._slot:
            deadline = self._now() + MAX_RUNTIME_SECONDS

            def step() -> None:
                job.done += 1
                if job.cancel.wait(_YIELD_SECONDS):
                    raise OptimizationCancelled
                if self._now() > deadline:
                    raise ValueError("Optimizasyon çok uzun sürdü ve durduruldu. Aralığı daraltın.")

            status = "failed"
            try:
                if job.cancel.is_set():
                    raise OptimizationCancelled
                job.status = "running"
                job.result = run(step)
                status = "completed"
            except OptimizationCancelled:
                status = "cancelled"
            except ValueError as exc:  # veri yetersiz, geçersiz ayar vb.: kullanıcıya söylenebilir
                job.error = str(exc)
            except Exception:
                logger.exception("Optimizasyon işi başarısız")
                job.error = "Optimizasyon tamamlanamadı. Lütfen tekrar deneyin."
            finally:
                # Durum EN SON yazılır: "completed" gören istek sonucu da görmeli.
                job.finished_at = self._now()
                job.status = status

    def get(self, job_id: str, user_id: str) -> Optional[Job]:
        """Yalnızca sahibine; başkasının işi "yok" sayılır."""
        with self._lock:
            self._drop_expired()
            job = self._jobs.get(job_id)
        return job if job is not None and job.user_id == user_id else None


jobs = JobRegistry()
