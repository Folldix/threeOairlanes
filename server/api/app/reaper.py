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
        orphan = (age > stale_after and verdict is not True) or (age > GRACE and verdict is False)
        if not orphan:
            continue
        msg = f"Run orphaned: no heartbeat for {int(age.total_seconds() // 60)} min (worker stopped or crashed)"
        failed = repo.save_run(run.model_copy(update={"status": RunStatus.failed, "error": msg, "updated_at": now}))
        log.warning("reaped run %s (%s, stage=%s): %s", run.id, run.status.value, run.stage, msg)
        reaped.append(failed)
        if bus is not None:
            try:
                bus.publish(failed.id, RunEvent(run_id=failed.id, status=failed.status, stage=failed.stage, progress=failed.progress,
                                                step=failed.step, error=failed.error).model_dump(mode="json"))
            except Exception as exc:  # best effort; DB is the source of truth
                log.warning("publish failed: %s", exc)
    return reaped
