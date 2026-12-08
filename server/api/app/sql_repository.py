"""PostgreSQL repository (SQLAlchemy 2, synchronous) storing each entity as a JSON document.

Pydantic models stay the single source of truth for the schema: a row is
(id, a few indexed columns, JSON payload = model_dump(mode="json")). Tables are created
with metadata.create_all() on startup (no Alembic migrations yet; schema changes inside the
JSON payload do not need DDL). Tested against SQLite; targets PostgreSQL in production.
"""
from __future__ import annotations

from typing import Callable, TypeVar
from uuid import UUID

from sqlalchemy import JSON, String, create_engine, func, select
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker
from sqlalchemy.pool import StaticPool

from .models import ACTIVE_STATUSES, Case, Geometry, Project, Result, Run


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

    def count_active_runs(self, user_id: str) -> int:
        with self._Session() as s:
            q = select(func.count()).select_from(RunRow).where(
                RunRow.user_id == user_id, RunRow.status.in_([x.value for x in ACTIVE_STATUSES])
            )
            return int(s.scalar(q) or 0)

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
