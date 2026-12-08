"""Run event bus: Redis pub/sub in production, in-memory doubles in tests.

Only small JSON events (RunEvent) travel here; no arrays.
Also carries the cooperative cancel flag that the worker polls while a container runs.
"""
from __future__ import annotations

import json
from typing import AsyncIterator, Protocol
from uuid import UUID

from .config import settings


def channel(run_id: UUID | str) -> str:
    return f"aerotunnel:run:{run_id}:events"


def cancel_key(run_id: UUID | str) -> str:
    return f"aerotunnel:run:{run_id}:cancel"


class EventBus(Protocol):
    def publish(self, run_id: UUID | str, event: dict) -> None: ...
    def request_cancel(self, run_id: UUID | str) -> None: ...
    def is_cancel_requested(self, run_id: UUID | str) -> bool: ...
    def subscribe(self, run_id: UUID | str, *, idle_timeout: float = 15.0) -> AsyncIterator[dict | None]:
        """Yields events; yields None after idle_timeout without messages (lets the caller re-check state)."""
        ...


class RedisEventBus:
    def __init__(self, url: str | None = None) -> None:
        import redis

        self._url = url or settings.redis_url
        self._sync = redis.Redis.from_url(self._url, socket_connect_timeout=2, socket_timeout=5)

    def publish(self, run_id, event):
        self._sync.publish(channel(run_id), json.dumps(event, separators=(",", ":")))

    def request_cancel(self, run_id):
        self._sync.set(cancel_key(run_id), "1", ex=24 * 3600)

    def is_cancel_requested(self, run_id):
        return self._sync.get(cancel_key(run_id)) is not None

    async def subscribe(self, run_id, *, idle_timeout=15.0):
        import redis.asyncio as aredis

        client = aredis.Redis.from_url(self._url)
        pubsub = client.pubsub()
        await pubsub.subscribe(channel(run_id))
        try:
            while True:
                msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=idle_timeout)
                if msg is None:
                    yield None
                    continue
                data = msg["data"]
                yield json.loads(data.decode() if isinstance(data, bytes) else data)
        finally:
            await pubsub.unsubscribe(channel(run_id))
            await pubsub.aclose()
            await client.aclose()


class InMemoryEventBus:
    """Records published events; subscribe() replays `scripted` events then ends (for tests)."""

    def __init__(self, scripted: list[dict] | None = None) -> None:
        self.published: list[tuple[str, dict]] = []
        self.cancelled: set[str] = set()
        self.scripted = list(scripted or [])

    def publish(self, run_id, event):
        self.published.append((str(run_id), event))

    def request_cancel(self, run_id):
        self.cancelled.add(str(run_id))

    def is_cancel_requested(self, run_id):
        return str(run_id) in self.cancelled

    async def subscribe(self, run_id, *, idle_timeout=15.0):
        for ev in self.scripted:
            yield ev
        yield None  # idle: caller re-checks state
