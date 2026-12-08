"""Pydantic models: single source of truth for the Case schema and the API.

Units: SI (m, s, kg, m/s) unless stated otherwise. TypeScript types in
packages/api-client are generated from the OpenAPI spec of these models.
"""
from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Annotated, Literal, Union
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator


def _now() -> datetime:
    return datetime.now(timezone.utc)


class _Base(BaseModel):
    model_config = ConfigDict(extra="forbid")


PositiveFloat = Annotated[float, Field(gt=0, allow_inf_nan=False)]
FiniteFloat = Annotated[float, Field(allow_inf_nan=False)]


# ---------------------------------------------------------------- enums
class SolverBackendKind(str, Enum):
    lbm_wasm = "lbm_wasm"
    lbm_tauri = "lbm_tauri"
    openfoam = "openfoam"


class RunStatus(str, Enum):
    queued = "queued"
    running = "running"
    completed = "completed"
    failed = "failed"
    cancelled = "cancelled"


class DomainMode(str, Enum):
    d2 = "2d"
    d3 = "3d"


# ---------------------------------------------------------------- project
class ProjectCreate(_Base):
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=2000)


class Project(ProjectCreate):
    id: UUID = Field(default_factory=uuid4)
    created_at: datetime = Field(default_factory=_now)


# ---------------------------------------------------------------- geometry
class GeometryFormat(str, Enum):
    stl = "stl"
    obj = "obj"
    glb = "glb"


class GeometryCreate(_Base):
    name: str = Field(min_length=1, max_length=200)
    format: GeometryFormat = GeometryFormat.stl
    size_bytes: int | None = Field(default=None, ge=0)


class Geometry(GeometryCreate):
    id: UUID = Field(default_factory=uuid4)
    project_id: UUID
    # Signed MinIO (S3) URLs; never raw bytes.
    source_url: str | None = None
    glb_url: str | None = None
    created_at: datetime = Field(default_factory=_now)


class GeometryRef(_Base):
    kind: Literal["mesh"] = "mesh"
    geometry_id: UUID
    scale: PositiveFloat = 1.0  # multiplier applied to mesh units -> metres


class CylinderPrimitive(_Base):
    kind: Literal["cylinder"] = "cylinder"
    diameter: PositiveFloat  # m
    # Length along the axis (m); None => spans the whole domain (2D / infinite cylinder).
    length: PositiveFloat | None = None
    # Centre position in the domain (m); None => automatic placement.
    center: tuple[FiniteFloat, FiniteFloat, FiniteFloat] | None = None


class SpherePrimitive(_Base):
    kind: Literal["sphere"] = "sphere"
    diameter: PositiveFloat  # m
    center: tuple[FiniteFloat, FiniteFloat, FiniteFloat] | None = None


GeometrySpec = Annotated[
    Union[GeometryRef, CylinderPrimitive, SpherePrimitive],
    Field(discriminator="kind"),
]


# ---------------------------------------------------------------- case parts
class DomainSpec(_Base):
    mode: DomainMode = DomainMode.d3
    size_x: PositiveFloat  # m, streamwise
    size_y: PositiveFloat  # m
    size_z: PositiveFloat  # m (ignored in 2D, but kept positive)
    nx: int = Field(gt=0, le=4096)  # cells
    ny: int = Field(gt=0, le=4096)
    nz: int = Field(gt=0, le=4096)  # must be 1 in 2D

    @model_validator(mode="after")
    def _check_2d(self) -> "DomainSpec":
        if self.mode is DomainMode.d2 and self.nz != 1:
            raise ValueError("nz must be 1 when mode is '2d'")
        return self


class FlowSpec(_Base):
    inlet_velocity: PositiveFloat  # U, m/s
    kinematic_viscosity: PositiveFloat = 1.516e-5  # nu, m^2/s (air, 20 C)
    density: PositiveFloat = 1.204  # rho, kg/m^3


class ReferenceSpec(_Base):
    length: PositiveFloat  # L_ref, m (e.g. cylinder diameter, chord)
    area: PositiveFloat  # A_ref, m^2 (frontal / planform area)


class SolverSpec(_Base):
    backend: SolverBackendKind = SolverBackendKind.lbm_wasm
    max_steps: int = Field(default=20000, gt=0, le=100_000_000)
    force_read_interval: int = Field(default=100, gt=0)  # K: steps between force readbacks


# ---------------------------------------------------------------- case
class CaseCreate(_Base):
    name: str = Field(min_length=1, max_length=200)
    geometry: GeometrySpec
    domain: DomainSpec
    flow: FlowSpec
    reference: ReferenceSpec
    solver: SolverSpec = Field(default_factory=SolverSpec)

    @model_validator(mode="after")
    def _check_force_interval(self) -> "CaseCreate":
        if self.solver.force_read_interval > self.solver.max_steps:
            raise ValueError("solver.force_read_interval must be <= solver.max_steps")
        return self


class Case(CaseCreate):
    id: UUID = Field(default_factory=uuid4)
    project_id: UUID
    created_at: datetime = Field(default_factory=_now)


# ---------------------------------------------------------------- run
class RunCreate(_Base):
    # Optional override of the backend declared in Case.solver.backend.
    backend: SolverBackendKind | None = None


class Run(_Base):
    id: UUID = Field(default_factory=uuid4)
    case_id: UUID
    status: RunStatus = RunStatus.queued
    backend: SolverBackendKind
    progress: float = Field(default=0.0, ge=0.0, le=1.0)
    step: int = Field(default=0, ge=0)
    error: str | None = None
    log_url: str | None = None  # signed MinIO URL of the run log
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)


# ---------------------------------------------------------------- result
class ForceSample(_Base):
    step: int = Field(ge=0)
    cd: FiniteFloat
    cl: FiniteFloat


class ArtifactLinks(_Base):
    """Signed MinIO URLs (30-day retention). Only links, never data arrays."""

    slices_url: str | None = None  # binary Float32/Float16 slices + JSON header
    surface_cp_url: str | None = None  # glTF/GLB with Cp vertex attribute
    force_history_url: str | None = None  # JSON/CSV force history
    vtk_url: str | None = None  # VTK export
    log_url: str | None = None


class Result(_Base):
    run_id: UUID
    cd: FiniteFloat | None = None
    cl: FiniteFloat | None = None
    step: int = Field(default=0, ge=0)
    # Short tail of the force history for quick display; full history is an artifact.
    history_tail: list[ForceSample] = Field(default_factory=list, max_length=1000)
    artifacts: ArtifactLinks = Field(default_factory=ArtifactLinks)
    created_at: datetime = Field(default_factory=_now)


# ---------------------------------------------------------------- WS events
class RunEvent(_Base):
    """Scalar-only event sent over WS /ws/runs/{id}."""

    type: Literal["run_event"] = "run_event"
    run_id: UUID
    status: RunStatus
    progress: float = Field(ge=0.0, le=1.0)
    step: int = Field(ge=0)
    cd: float | None = None
    cl: float | None = None
