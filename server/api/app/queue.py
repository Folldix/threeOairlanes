"""Celery dispatch helpers. Never raise: callers decide what a failed publish means."""
from __future__ import annotations

import logging
from typing import Protocol

from celery import Celery

from .config import settings

log = logging.getLogger("aerotunnel.queue")

TASK_NAME = "worker.tasks.run_openfoam_case"


class RunQueue(Protocol):
    def enqueue(self, run_id: str) -> bool: ...
    def revoke(self, run_id: str) -> None: ...


class CeleryRunQueue:
    def __init__(self) -> None:
        self._celery: Celery | None = None

    def _app(self) -> Celery:
        if self._celery is None:
            c = Celery("aerotunnel-api", broker=settings.broker_url)
            c.conf.broker_connection_retry_on_startup = False
            c.conf.broker_transport_options = {"socket_connect_timeout": 2, "socket_timeout": 2, "max_retries": 1}
            self._celery = c
        return self._celery

    def enqueue(self, run_id: str) -> bool:
        try:
            # task_id == run_id so the task can be revoked by run id.
            self._app().send_task(TASK_NAME, args=[run_id], task_id=run_id, retry=False)
            return True
        except Exception as exc:  # broker down etc.
            log.warning("Could not enqueue run %s: %s", run_id, exc)
            return False

    def revoke(self, run_id: str) -> None:
        """Drops the task if it has not started yet. Running tasks stop cooperatively via the cancel flag."""
        try:
            self._app().control.revoke(run_id, terminate=False)
        except Exception as exc:
            log.warning("Could not revoke run %s: %s", run_id, exc)


class NullRunQueue:
    """CELERY_ENABLED=false: runs just stay 'queued'."""

    def enqueue(self, run_id: str) -> bool:
        return True

    def revoke(self, run_id: str) -> None:
        return None


def make_queue() -> RunQueue:
    return CeleryRunQueue() if settings.celery_enabled else NullRunQueue()
