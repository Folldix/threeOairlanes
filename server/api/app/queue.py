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


def inspect_task_ids(celery_app: Celery, *, timeout: float = 2.0) -> set[str] | None:
    """Ids of tasks that Celery workers hold (active + reserved + scheduled). None when ANY inspect call got no
    answer (no worker replied, broker down): the caller must then treat liveness as unknown, never as 'lost'."""
    try:
        insp = celery_app.control.inspect(timeout=timeout)
        parts = (insp.active(), insp.reserved(), insp.scheduled())
    except Exception as exc:
        log.warning("celery inspect failed: %s", exc)
        return None
    if any(p is None for p in parts):
        return None
    ids: set[str] = set()
    for part in parts:
        for tasks in part.values():
            for t in tasks:
                tid = t.get("id") or (t.get("request") or {}).get("id")  # scheduled() nests the task under "request"
                if tid:
                    ids.add(str(tid))
    return ids


def broker_pending_ids(broker_url: str, queues: tuple[str, ...] = ("celery",)) -> set[str] | None:
    """Ids of tasks still waiting in the Redis broker lists (not yet prefetched by a worker, so invisible to inspect).
    None if the broker cannot be read."""
    import json

    try:
        import redis

        r = redis.Redis.from_url(broker_url, socket_connect_timeout=2, socket_timeout=3)
        ids: set[str] = set()
        for q in queues:
            for raw in r.lrange(q, 0, -1):
                try:
                    tid = json.loads(raw).get("headers", {}).get("id")
                except (ValueError, AttributeError):
                    continue
                if tid:
                    ids.add(str(tid))
        return ids
    except Exception as exc:
        log.warning("cannot read broker queue: %s", exc)
        return None


class NullRunQueue:
    """CELERY_ENABLED=false: runs just stay 'queued'."""

    def enqueue(self, run_id: str) -> bool:
        return True

    def revoke(self, run_id: str) -> None:
        return None


def make_queue() -> RunQueue:
    return CeleryRunQueue() if settings.celery_enabled else NullRunQueue()
