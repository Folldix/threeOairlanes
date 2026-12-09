"""Repository abstraction. InMemoryRepository (tests/dev) and SqlRepository (PostgreSQL, see sql_repository.py)."""
from __future__ import annotations

import threading
from datetime import datetime, timezone
from typing import Iterable, Protocol
from uuid import UUID

from .models import ACTIVE_STATUSES, Case, Geometry, Project, Result, Run, RunStatus


def plan_transition(cur: Run, changes: dict, expected_from: Iterable[RunStatus] | None, stale_before: datetime | None) -> Run | None:
    """Pure decision shared by all repositories: the run after the transition, or None if a guard fails.

    Guards: `expected_from` (None = any NON-terminal status, so a finished run is never resurrected), and
    `stale_before` (the heartbeat `updated_at` must still be older than this, i.e. nobody refreshed it since the caller
    decided the run was dead). `changes` is MERGED into the stored row, not written over a stale copy; `updated_at`
    is refreshed unless given explicitly."""
    allowed = frozenset(expected_from) if expected_from is not None else ACTIVE_STATUSES
    if cur.status not in allowed:
        return None
    if stale_before is not None and not cur.updated_at < stale_before:
        return None
    upd = dict(changes)
    upd.setdefault("updated_at", datetime.now(timezone.utc))
    return cur.model_copy(update=upd)


class Repository(Protocol):
    def add_project(self, p: Project) -> Project: ...
    def list_projects(self) -> list[Project]: ...
    def get_project(self, id: UUID) -> Project | None: ...
    def add_case(self, c: Case) -> Case: ...
    def list_cases(self, project_id: UUID) -> list[Case]: ...
    def get_case(self, id: UUID) -> Case | None: ...
    def add_run(self, r: Run) -> Run: ...
    def get_run(self, id: UUID) -> Run | None: ...
    def save_run(self, r: Run) -> Run: ...  # unconditional upsert: only for creation and tests
    def transition_run(self, run_id: UUID, *, expected_from: Iterable[RunStatus] | None = None,
                       stale_before: datetime | None = None, **changes) -> Run | None: ...  # atomic conditional update
    def count_active_runs(self, user_id: str) -> int: ...
    def add_run_if_under_limit(self, r: Run, limit: int) -> Run | None: ...  # atomic check + insert; None if the limit is reached
    def list_runs_by_status(self, statuses: Iterable[RunStatus]) -> list[Run]: ...
    def get_result(self, run_id: UUID) -> Result | None: ...
    def save_result(self, r: Result) -> Result: ...
    def add_geometry(self, g: Geometry) -> Geometry: ...
    def get_geometry(self, id: UUID) -> Geometry | None: ...
    def save_geometry(self, g: Geometry) -> Geometry: ...


class InMemoryRepository:
    def __init__(self) -> None:
        self._projects: dict[UUID, Project] = {}
        self._cases: dict[UUID, Case] = {}
        self._runs: dict[UUID, Run] = {}
        self._results: dict[UUID, Result] = {}
        self._geometries: dict[UUID, Geometry] = {}
        self._lock = threading.Lock()

    def add_project(self, p: Project) -> Project:
        self._projects[p.id] = p
        return p

    def list_projects(self) -> list[Project]:
        return list(self._projects.values())

    def get_project(self, id: UUID) -> Project | None:
        return self._projects.get(id)

    def add_case(self, c: Case) -> Case:
        self._cases[c.id] = c
        return c

    def list_cases(self, project_id: UUID) -> list[Case]:
        return [c for c in self._cases.values() if c.project_id == project_id]

    def get_case(self, id: UUID) -> Case | None:
        return self._cases.get(id)

    def add_run(self, r: Run) -> Run:
        self._runs[r.id] = r
        return r

    def get_run(self, id: UUID) -> Run | None:
        return self._runs.get(id)

    def save_run(self, r: Run) -> Run:
        with self._lock:
            self._runs[r.id] = r
        return r

    def transition_run(self, run_id: UUID, *, expected_from: Iterable[RunStatus] | None = None,
                       stale_before: datetime | None = None, **changes) -> Run | None:
        with self._lock:
            cur = self._runs.get(run_id)
            new = plan_transition(cur, changes, expected_from, stale_before) if cur is not None else None
            if new is not None:
                self._runs[run_id] = new
            return new

    def get_result(self, run_id: UUID) -> Result | None:
        return self._results.get(run_id)

    def save_result(self, r: Result) -> Result:
        self._results[r.run_id] = r
        return r

    def count_active_runs(self, user_id: str) -> int:
        return sum(1 for r in self._runs.values() if r.user_id == user_id and r.status in ACTIVE_STATUSES)

    def add_run_if_under_limit(self, r: Run, limit: int) -> Run | None:
        with self._lock:
            if self.count_active_runs(r.user_id) >= limit:
                return None
            return self.add_run(r)

    def list_runs_by_status(self, statuses: Iterable[RunStatus]) -> list[Run]:
        wanted = set(statuses)
        return [r for r in self._runs.values() if r.status in wanted]

    def add_geometry(self, g: Geometry) -> Geometry:
        self._geometries[g.id] = g
        return g

    def get_geometry(self, id: UUID) -> Geometry | None:
        return self._geometries.get(id)

    def save_geometry(self, g: Geometry) -> Geometry:
        self._geometries[g.id] = g
        return g
