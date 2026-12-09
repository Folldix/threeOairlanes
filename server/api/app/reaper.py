"""Orphan-run reaper. A run in meshing/solving/postprocessing whose worker died (OOM, host reboot, kill -9)
would stay active forever and block the user's "1 active run" slot. The worker heartbeats `Run.updated_at`
while it executes; this module fails runs whose heartbeat stopped.

Used by: API startup, worker startup and the periodic Celery beat task (worker/tasks.py).
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Callable

from .config import settings
from .events import EventBus
from .models import Run, RunEvent, RunStatus
from .repository import Repository

log = logging.getLogger("aerotunnel.reaper")

RUNNING_STATUSES = (RunStatus.meshing, RunStatus.solving, RunStatus.postprocessing)
GRACE = timedelta(minutes=2)  # minimum silence before a "no live Celery task" verdict is trusted


def reap_orphans(
    repo: Repository,
    bus: EventBus | None = None,
    *,
    stale_after: timedelta | None = None,
    alive: Callable[[str], bool | None] | None = None,
    now: datetime | None = None,
) -> list[Run]:
    """Fail orphaned runs. `alive(run_id)` -> True (task is executing), False (no worker has it), None (unknown).

    A run is an orphan when
      * its heartbeat is older than `stale_after` and the task is not confirmed alive, or
      * its heartbeat is older than a 2 min grace and the broker positively reports no such task.
    Returns the runs that were failed (so the caller can remove their containers).
    """
    stale_after = stale_after if stale_after is not None else timedelta(minutes=settings.reaper_stale_minutes)
    now = now or datetime.now(timezone.utc)
    reaped: list[Run] = []
    for run in repo.list_runs_by_status(RUNNING_STATUSES):
        age = now - run.updated_at
        verdict = alive(str(run.id)) if alive and age > min(GRACE, stale_after) else None
        by_age = age > stale_after and verdict is not True
        if not (by_age or (age > GRACE and verdict is False)):
            continue
        msg = f"Run orphaned: no heartbeat for {int(age.total_seconds() // 60)} min (worker stopped or crashed)"
        # Conditional write: only if the run is STILL active and its heartbeat is still older than the cut-off the verdict
        # was based on. A worker that finished (done/cancelled/failed) or heartbeated since we listed the runs wins.
        cutoff = now - (stale_after if by_age else GRACE)
        failed = repo.transition_run(run.id, expected_from=RUNNING_STATUSES, stale_before=cutoff,
                                     status=RunStatus.failed, error=msg, updated_at=now)
        if failed is None:
            log.info("reaper skipped run %s: it changed state or heartbeated meanwhile", run.id)
            continue
        log.warning("reaped run %s (%s, stage=%s): %s", run.id, run.status.value, run.stage, msg)
        reaped.append(failed)
        _publish(bus, failed)
    return reaped


def _publish(bus: EventBus | None, run: Run) -> None:
    if bus is None:
        return
    try:
        bus.publish(run.id, RunEvent(run_id=run.id, status=run.status, stage=run.stage, progress=run.progress,
                                     step=run.step, error=run.error).model_dump(mode="json"))
    except Exception as exc:  # best effort; DB is the source of truth
        log.warning("publish failed: %s", exc)


QUEUED_LOST_MSG = "Задачу втрачено чергою, запустіть повторно"


def reap_stuck_queued(
    repo: Repository,
    bus: EventBus | None = None,
    *,
    sla: timedelta | None = None,
    hard_sla: timedelta | None = None,
    queued_task_ids: Callable[[], set[str] | None] | None = None,
    now: datetime | None = None,
) -> list[Run]:
    """Fail runs stuck in `queued` whose Celery task is gone (lost broker message, flushed Redis), freeing the user's slot.

    `queued_task_ids()` returns every task id Celery knows (workers' active/reserved/scheduled + the broker's pending list)
    or None when that could not be determined (inspect timeout, broker unreadable). Then:
      * age > sla and ids known and the run is not among them -> failed;
      * ids unknown -> never judged by the normal SLA, only by the much longer `hard_sla`.
    The write is conditional on `status='queued'`, so a worker that just claimed the run (or a cancel) wins the race."""
    sla = sla if sla is not None else timedelta(minutes=settings.reaper_queued_sla_minutes)
    hard_sla = hard_sla if hard_sla is not None else timedelta(minutes=settings.reaper_queued_hard_sla_minutes)
    now = now or datetime.now(timezone.utc)
    candidates = [r for r in repo.list_runs_by_status([RunStatus.queued]) if now - r.created_at > sla]
    if not candidates:
        return []
    try:
        known = queued_task_ids() if queued_task_ids else None
    except Exception as exc:
        log.warning("queued liveness check failed: %s", exc)
        known = None
    reaped: list[Run] = []
    for run in candidates:
        age = now - run.created_at
        if known is not None:
            lost = str(run.id) not in known
        else:
            lost = age > max(hard_sla, sla)
        if not lost:
            continue
        failed = repo.transition_run(run.id, expected_from=[RunStatus.queued], stale_before=now - sla,
                                     status=RunStatus.failed, error=QUEUED_LOST_MSG, updated_at=now)
        if failed is None:
            continue
        log.warning("reaped queued run %s: no Celery task after %d min (ids %s)", run.id, int(age.total_seconds() // 60),
                    "known" if known is not None else "unknown")
        reaped.append(failed)
        _publish(bus, failed)
    return reaped
