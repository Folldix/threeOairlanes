"""PostgreSQL repository (SQLAlchemy 2, synchronous) storing each entity as a JSON document.

Pydantic models stay the single source of truth for the schema: a row is
(id, a few indexed columns, JSON payload = model_dump(mode="json")). Tables are created
with metadata.create_all() on startup (no Alembic migrations yet; schema changes inside the
JSON payload do not need DDL). Tested against SQLite; targets PostgreSQL in production.
"""
from __future__ import annotations

import threading
from contextlib import nullcontext
from datetime import datetime
from typing import Callable, Iterable, TypeVar
from uuid import UUID

from sqlalchemy import JSON, String, create_engine, func, select, text, update
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker
from sqlalchemy.pool import StaticPool

from .models import ACTIVE_STATUSES, Case, Geometry, Project, Result, Run, RunStatus
from .repository import plan_transition


class Base(DeclarativeBase):
    pass


class _Doc:
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    data: Mapped[dict] = mapped_column(JSON)


class ProjectRow(_Doc, Base):
    __tablename__ = "projects"


class CaseRow(_Doc, Base):
    __tablename__ = "cases"
    project_id: Mapped[str] = mapped_column(String(36), index=True)


class GeometryRow(_Doc, Base):
    __tablename__ = "geometries"


class RunRow(_Doc, Base):
    __tablename__ = "runs"
    user_id: Mapped[str] = mapped_column(String(200), index=True)
    status: Mapped[str] = mapped_column(String(20), index=True)


class ResultRow(_Doc, Base):
    __tablename__ = "results"  # id == run_id


M = TypeVar("M")


class SqlRepository:
    def __init__(self, url: str, *, create_tables: bool = True) -> None:
        kwargs = {}
        if url.startswith("sqlite") and ":memory:" in url:
            kwargs = dict(connect_args={"check_same_thread": False}, poolclass=StaticPool)
        self.engine = create_engine(url, pool_pre_ping=True, **kwargs)
        self._Session = sessionmaker(self.engine, expire_on_commit=False)
        self._local_lock = threading.Lock()  # SQLite/dev only; PostgreSQL uses a per-user advisory lock
        if create_tables:
            Base.metadata.create_all(self.engine)

    # ---- helpers
    def _put(self, row_cls, obj, **cols) -> None:
        with self._Session.begin() as s:
            row = s.get(row_cls, str(obj.id))
            payload = obj.model_dump(mode="json")
            if row is None:
                s.add(row_cls(id=str(obj.id), data=payload, **cols))
            else:
                row.data = payload
                for k, v in cols.items():
                    setattr(row, k, v)

    def _get(self, row_cls, model: Callable[..., M], id: UUID) -> M | None:
        with self._Session() as s:
            row = s.get(row_cls, str(id))
            return model.model_validate(row.data) if row else None

    # ---- projects
    def add_project(self, p: Project) -> Project:
        self._put(ProjectRow, p)
        return p

    def list_projects(self) -> list[Project]:
        with self._Session() as s:
            return [Project.model_validate(r.data) for r in s.scalars(select(ProjectRow))]

    def get_project(self, id: UUID) -> Project | None:
        return self._get(ProjectRow, Project, id)

    # ---- cases
    def add_case(self, c: Case) -> Case:
        self._put(CaseRow, c, project_id=str(c.project_id))
        return c

    def list_cases(self, project_id: UUID) -> list[Case]:
        with self._Session() as s:
            rows = s.scalars(select(CaseRow).where(CaseRow.project_id == str(project_id)))
            return [Case.model_validate(r.data) for r in rows]

    def get_case(self, id: UUID) -> Case | None:
        return self._get(CaseRow, Case, id)

    # ---- runs
    def add_run(self, r: Run) -> Run:
        return self.save_run(r)

    def save_run(self, r: Run) -> Run:
        self._put(RunRow, r, user_id=r.user_id, status=r.status.value)
        return r

    def get_run(self, id: UUID) -> Run | None:
        return self._get(RunRow, Run, id)

    def transition_run(self, run_id: UUID, *, expected_from: Iterable[RunStatus] | None = None,
                       stale_before: datetime | None = None, **changes) -> Run | None:
        """Atomic conditional transition (see repository.plan_transition). The row is locked (SELECT ... FOR UPDATE on
        PostgreSQL, process lock on SQLite), the guards are evaluated on the freshly read row, and the write is a
        conditional `UPDATE ... WHERE id=:id AND status=:seen` whose rowcount is checked (0 rows -> None)."""
        is_pg = self.engine.dialect.name == "postgresql"
        with (nullcontext() if is_pg else self._local_lock), self._Session.begin() as s:
            row = s.execute(select(RunRow).where(RunRow.id == str(run_id)).with_for_update()).scalar_one_or_none()
            if row is None:
                return None
            cur = Run.model_validate(row.data)
            new = plan_transition(cur, changes, expected_from, stale_before)
            if new is None:
                return None
            res = s.execute(update(RunRow).where(RunRow.id == str(run_id), RunRow.status == row.status)
                            .values(data=new.model_dump(mode="json"), status=new.status.value))
            return new if res.rowcount == 1 else None

    def count_active_runs(self, user_id: str) -> int:
        with self._Session() as s:
            q = select(func.count()).select_from(RunRow).where(
                RunRow.user_id == user_id, RunRow.status.in_([x.value for x in ACTIVE_STATUSES])
            )
            return int(s.scalar(q) or 0)

    def add_run_if_under_limit(self, r: Run, limit: int) -> Run | None:
        """Atomic 'count active + insert'. PostgreSQL: transaction-scoped advisory lock keyed by the user, so
        concurrent API processes/threads serialise per user. Other dialects (SQLite in tests): process-wide lock."""
        is_pg = self.engine.dialect.name == "postgresql"
        with (nullcontext() if is_pg else self._local_lock), self._Session.begin() as s:
            if is_pg:
                s.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:u, 0))"), {"u": r.user_id})
            q = select(func.count()).select_from(RunRow).where(
                RunRow.user_id == r.user_id, RunRow.status.in_([x.value for x in ACTIVE_STATUSES])
            )
            if int(s.scalar(q) or 0) >= limit:
                return None
            s.add(RunRow(id=str(r.id), data=r.model_dump(mode="json"), user_id=r.user_id, status=r.status.value))
        return r

    def list_runs_by_status(self, statuses: Iterable[RunStatus]) -> list[Run]:
        with self._Session() as s:
            rows = s.scalars(select(RunRow).where(RunRow.status.in_([x.value for x in statuses])))
            return [Run.model_validate(r.data) for r in rows]

    # ---- results
    def get_result(self, run_id: UUID) -> Result | None:
        return self._get(ResultRow, Result, run_id)

    def save_result(self, r: Result) -> Result:
        with self._Session.begin() as s:
            row = s.get(ResultRow, str(r.run_id))
            payload = r.model_dump(mode="json")
            if row is None:
                s.add(ResultRow(id=str(r.run_id), data=payload))
            else:
                row.data = payload
        return r

    # ---- geometries
    def add_geometry(self, g: Geometry) -> Geometry:
        self._put(GeometryRow, g)
        return g

    def save_geometry(self, g: Geometry) -> Geometry:
        self._put(GeometryRow, g)
        return g

    def get_geometry(self, id: UUID) -> Geometry | None:
        return self._get(GeometryRow, Geometry, id)
