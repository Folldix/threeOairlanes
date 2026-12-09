import logging
from functools import lru_cache
from datetime import timedelta

from celery.signals import worker_ready

from .celery_app import app

log = logging.getLogger("aerotunnel.worker")


def build_deps(*, ensure_bucket: bool = True):
    """Production wiring: shared DB, MinIO, Redis bus, Docker runner."""
    from app.config import settings
    from app.events import RedisEventBus
    from app.sql_repository import SqlRepository
    from app.storage import S3Storage

    from .pipeline import Deps
    from .runner import DockerRunner

    if not settings.database_url:
        raise RuntimeError("DATABASE_URL is required for the worker (it shares the DB with the API)")
    storage = S3Storage()
    if ensure_bucket:
        storage.ensure_bucket()
    return Deps(repo=SqlRepository(settings.database_url), storage=storage, bus=RedisEventBus(), runner=DockerRunner())


@app.task(name="worker.tasks.run_openfoam_case", bind=True, acks_late=True)
def run_openfoam_case(self, run_id: str) -> dict:
    """queued -> meshing -> solving -> postprocessing -> done | failed | cancelled."""
    from uuid import UUID

    from .pipeline import execute_run

    run = execute_run(UUID(run_id), build_deps())
    return {"run_id": run_id, "status": run.status.value if run else "unknown"}


@lru_cache(maxsize=1)
def _maintenance_deps():
    return build_deps(ensure_bucket=False)


def celery_task_alive(run_id: str) -> bool | None:
    """True/False from the broker's view of workers' tasks (task_id == run_id); None if no worker answered."""
    from app.queue import inspect_task_ids

    ids = inspect_task_ids(app)
    return None if ids is None else run_id in ids


def celery_known_task_ids() -> set[str] | None:
    """Every task id Celery knows: workers' active/reserved/scheduled + still pending in the broker list (a task waiting
    behind a busy concurrency-1 worker is not reserved yet). None if either source could not be read -> liveness unknown."""
    from app.config import settings
    from app.queue import broker_pending_ids, inspect_task_ids

    held = inspect_task_ids(app)
    pending = broker_pending_ids(settings.broker_url)
    if held is None or pending is None:
        return None
    return held | pending


def cleanup_workdirs(work_dir: str, keep_run_ids: set[str], *, min_age_s: float = 3600.0, now: float | None = None) -> list[str]:
    """Delete <work_dir>/<run_id> left behind by crashed workers (a normal run removes its own dir).
    Only dirs of runs that are not active and untouched for `min_age_s` are removed."""
    import re
    import shutil
    import time
    from pathlib import Path

    root, removed, now = Path(work_dir), [], (time.time() if now is None else now)
    if not root.is_dir():
        return removed
    for d in root.iterdir():
        if not (d.is_dir() and re.fullmatch(r"[0-9a-f-]{36}", d.name)) or d.name in keep_run_ids:
            continue
        try:
            if now - d.stat().st_mtime >= min_age_s:
                shutil.rmtree(d, ignore_errors=True)
                removed.append(d.name)
        except OSError:
            continue
    return removed


def reap_and_clean(*, stale_after: timedelta | None = None) -> dict:
    """Fail orphaned runs (DB) and remove stray aerotunnel-* containers (Docker). Safe to call repeatedly."""
    from app.models import ACTIVE_STATUSES
    from app.reaper import reap_orphans, reap_stuck_queued

    deps = _maintenance_deps()
    reaped = reap_orphans(deps.repo, deps.bus, stale_after=stale_after, alive=celery_task_alive)
    reaped += reap_stuck_queued(deps.repo, deps.bus, queued_task_ids=celery_known_task_ids)
    keep = {str(r.id) for r in deps.repo.list_runs_by_status(ACTIVE_STATUSES)}
    removed = deps.runner.remove_orphans(keep)
    dirs = cleanup_workdirs(deps.cfg.work_dir, keep)
    if reaped or removed or dirs:
        log.warning("reaper: failed %d orphan run(s), removed %d container(s), %d work dir(s)", len(reaped), len(removed), len(dirs))
    return {"reaped": [str(r.id) for r in reaped], "containers_removed": removed, "workdirs_removed": dirs}


@app.task(name="worker.tasks.reap_orphans")
def reap_orphans_task() -> dict:
    return reap_and_clean()


@app.task(name="worker.tasks.purge_expired_artifacts")
def purge_expired_artifacts_task() -> dict:
    """Backup for the bucket lifecycle rule: delete objects older than RETENTION_DAYS."""
    from app.config import settings
    from app.storage import S3Storage, purge_expired

    st = S3Storage()
    n = purge_expired(st, settings.retention_days)
    if n:
        log.info("retention purge: deleted %d object(s) older than %d days", n, settings.retention_days)
    return {"deleted": n}


@worker_ready.connect
def _reap_on_startup(**_kw) -> None:
    """A restarted worker has lost its containers' supervisor: fail runs whose heartbeat is already stale."""
    from app.config import settings

    try:
        reap_and_clean(stale_after=timedelta(seconds=settings.reaper_startup_stale_seconds))
    except Exception as exc:  # DB/Docker not ready must not stop the worker; beat retries every minute
        log.warning("startup reaper failed: %s", exc)
