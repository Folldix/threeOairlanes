import logging

from .celery_app import app

log = logging.getLogger("aerotunnel.worker")


def build_deps():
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
    storage.ensure_bucket()
    return Deps(repo=SqlRepository(settings.database_url), storage=storage, bus=RedisEventBus(), runner=DockerRunner())


@app.task(name="worker.tasks.run_openfoam_case", bind=True, acks_late=True)
def run_openfoam_case(self, run_id: str) -> dict:
    """queued -> meshing -> solving -> postprocessing -> done | failed | cancelled."""
    from uuid import UUID

    from .pipeline import execute_run

    run = execute_run(UUID(run_id), build_deps())
    return {"run_id": run_id, "status": run.status.value if run else "unknown"}
