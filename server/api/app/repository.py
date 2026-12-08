"""Repository abstraction. InMemoryRepository (tests/dev) and SqlRepository (PostgreSQL, see sql_repository.py)."""
from __future__ import annotations

import threading
from typing import Iterable, Protocol
from uuid import UUID

from .models import ACTIVE_STATUSES, Case, Geometry, Project, Result, Run, RunStatus


class Repository(Protocol):
    def add_project(self, p: Project) -> Project: ...
    def list_projects(self) -> list[Project]: ...
    def get_project(self, id: UUID) -> Project | None: ...
    def add_case(self, c: Case) -> Case: ...
    def list_cases(self, project_id: UUID) -> list[Case]: ...
    def get_case(self, id: UUID) -> Case | None: ...
    def add_run(self, r: Run) -> Run: ...
    def get_run(self, id: UUID) -> Run | None: ...
    def save_run(self, r: Run) -> Run: ...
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
        self._runs[r.id] = r
        return r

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
