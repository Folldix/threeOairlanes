"""Celery enqueue helper. Never raises: an unreachable broker leaves the run queued."""
from __future__ import annotations

import logging

from celery import Celery

from .config import settings

log = logging.getLogger("aerotunnel.queue")

_celery: Celery | None = None


def _app() -> Celery:
    global _celery
    if _celery is None:
        _celery = Celery("aerotunnel-api", broker=settings.broker_url)
        _celery.conf.broker_connection_retry_on_startup = False
        _celery.conf.broker_transport_options = {
            "socket_connect_timeout": 2,
            "socket_timeout": 2,
            "max_retries": 1,
        }
    return _celery


def enqueue_run(run_id: str) -> bool:
    """Returns True if the task was published, False otherwise."""
    if not settings.celery_enabled:
        return False
    try:
        _app().send_task(
            "worker.tasks.run_openfoam_case",
            args=[run_id],
            retry=False,
        )
        return True
    except Exception as exc:  # broker down etc.
        log.warning("Could not enqueue run %s: %s", run_id, exc)
        return False
