"""Repository abstraction; in-memory now, PostgreSQL later."""
from __future__ import annotations

from typing import Protocol
from uuid import UUID

from .models import Case, Project, Result, Run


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
    def get_result(self, run_id: UUID) -> Result | None: ...
    def save_result(self, r: Result) -> Result: ...


class InMemoryRepository:
    def __init__(self) -> None:
        self._projects: dict[UUID, Project] = {}
        self._cases: dict[UUID, Case] = {}
        self._runs: dict[UUID, Run] = {}
        self._results: dict[UUID, Result] = {}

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
