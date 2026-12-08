"""Service wiring (FastAPI dependencies). Tests override these via app.dependency_overrides."""
from __future__ import annotations

import os

from fastapi import Header

from .config import settings
from .events import EventBus, InMemoryEventBus, RedisEventBus
from .queue import RunQueue, make_queue
from .repository import InMemoryRepository, Repository
from .storage import MemoryStorage, S3Storage, Storage

_repo: Repository | None = None
_storage: Storage | None = None
_bus: EventBus | None = None
_queue: RunQueue | None = None


def make_repo() -> Repository:
    if settings.database_url:
        from .sql_repository import SqlRepository

        return SqlRepository(settings.database_url)
    return InMemoryRepository()


def get_repo() -> Repository:
    global _repo
    if _repo is None:
        _repo = make_repo()
    return _repo


def get_storage() -> Storage:
    global _storage
    if _storage is None:
        _storage = MemoryStorage() if os.getenv("STORAGE_BACKEND") == "memory" else S3Storage()
    return _storage


def get_bus() -> EventBus:
    global _bus
    if _bus is None:
        _bus = InMemoryEventBus() if not settings.celery_enabled else RedisEventBus()
    return _bus


def get_queue() -> RunQueue:
    global _queue
    if _queue is None:
        _queue = make_queue()
    return _queue


def get_user_id(x_user_id: str | None = Header(default=None, max_length=200)) -> str:
    """Authentication stub: the user is whatever X-User-Id says ('anonymous' if absent)."""
    return (x_user_id or "anonymous").strip() or "anonymous"
