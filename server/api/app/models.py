"""Pydantic models: single source of truth for the Case schema and the API.

Units: SI (m, s, kg, m/s) unless stated otherwise. TypeScript types in
packages/api-client are generated from the OpenAPI spec of these models.
"""
from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Annotated, Literal, Union
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, model_validator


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
    """queued -> meshing -> solving -> postprocessing -> done (or failed / cancelled)."""

    queued = "queued"
    meshing = "meshing"
    solving = "solving"
    postprocessing = "postprocessing"
    done = "done"
    failed = "failed"
    cancelled = "cancelled"


TERMINAL_STATUSES = frozenset({RunStatus.done, RunStatus.failed, RunStatus.cancelled})
ACTIVE_STATUSES = frozenset(set(RunStatus) - TERMINAL_STATUSES)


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


class GeometryStatus(str, Enum):
    pending_upload = "pending_upload"  # record created, waiting for PUT to the signed URL
    valid = "valid"  # uploaded and passed server-side validation
    invalid = "invalid"  # uploaded but rejected (see validation.errors)


class StlValidation(_Base):
    """Result of the server-side STL check."""

    ok: bool
    encoding: Literal["binary", "ascii"] | None = None
    size_bytes: int = Field(default=0, ge=0)
    triangles: int = Field(default=0, ge=0)
    vertices: int = Field(default=0, ge=0)  # unique (welded) vertices
    open_edges: int = Field(default=0, ge=0)  # edges used by exactly 1 triangle
    non_manifold_edges: int = Field(default=0, ge=0)  # edges used by > 2 triangles
    degenerate_triangles: int = Field(default=0, ge=0)
    closed: bool = False  # every edge belongs to exactly 2 triangles
    bounds: tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat] | None = None  # xmin,ymin,zmin,xmax,ymax,zmax in mesh units
    errors: list[str] = Field(default_factory=list)


class GeometryCreate(_Base):
    project_id: UUID
    name: str = Field(min_length=1, max_length=200)
    format: GeometryFormat = GeometryFormat.stl  # only "stl" is accepted by the server pipeline
    size_bytes: int = Field(gt=0)  # declared size, checked against the limit up-front and re-checked after upload


class Geometry(GeometryCreate):
    id: UUID = Field(default_factory=uuid4)
    status: GeometryStatus = GeometryStatus.pending_upload
    validation: StlValidation | None = None
    # Signed MinIO (S3) GET URLs (short-lived, regenerated on every read); never raw bytes.
    source_url: str | None = None
    glb_url: str | None = None
    # SHA-256 (hex) of the validated STL bytes, set by `complete`. The immutable object lives at
    # geometries/{id}/{sha256}.stl; runs bind this hash and the worker re-verifies it before use.
    sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    created_at: datetime = Field(default_factory=_now)


class GeometryUpload(_Base):
    """Response of POST /api/geometries: the record plus a presigned PUT URL."""

    geometry: Geometry
    upload_url: str
    upload_method: Literal["PUT"] = "PUT"
    upload_headers: dict[str, str] = Field(default_factory=dict)
    expires_in: int  # seconds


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
    # Wind-axes orientation of the freestream relative to the body (OpenFOAM pipeline). SAME convention as the
    # client (crates/geometry transform.rs). Body frame: x streamwise, y up, z span. With a = alpha, b = beta:
    #   flow direction d = (cos a cos b, sin a, -cos a sin b);  Cd = F.d
    #   lift direction l = normalize(y - (y.d) d) (perpendicular to d, in the (d, y) plane, +y side);  Cl = F.l
    #   side direction s = d x l (= +z at 0 deg);  Cs = F.s
    # alpha > 0: the flow comes from below (+y component), so lift is positive along +y.
    # beta > 0: the wind comes from +z (the flow has a -z component). Sideslip must be 0 in 2D mode.
    angle_of_attack_deg: float = Field(default=0.0, ge=-90, le=90, allow_inf_nan=False)
    sideslip_deg: float = Field(default=0.0, ge=-90, le=90, allow_inf_nan=False)
    turbulence_intensity: float = Field(default=0.01, gt=0, le=0.2)  # I = u'/U at the inlet (k-omega SST)


class ReferenceSpec(_Base):
    length: PositiveFloat  # L_ref, m (e.g. cylinder diameter, chord)
    area: PositiveFloat  # A_ref, m^2 (frontal / planform area)


class SolverSpec(_Base):
    backend: SolverBackendKind = SolverBackendKind.lbm_wasm
    max_steps: int = Field(default=20000, gt=0, le=100_000_000)
    force_read_interval: int = Field(default=100, gt=0)  # K: steps between force readbacks
    # OpenFOAM only: snappyHexMesh surface refinement level (0 = base block mesh).
    mesh_refinement_level: int = Field(default=3, ge=0, le=6)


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
        if self.domain.mode is DomainMode.d2 and self.flow.sideslip_deg != 0:
            raise ValueError("flow.sideslip_deg must be 0 when domain.mode is '2d'")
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
    user_id: str = "anonymous"  # from X-User-Id until real auth lands
    status: RunStatus = RunStatus.queued
    backend: SolverBackendKind
    stage: str | None = None  # fine-grained stage, e.g. "snappyHexMesh", "simpleFoam", "pvpython"
    progress: float = Field(default=0.0, ge=0.0, le=1.0)
    step: int = Field(default=0, ge=0)  # solver iteration
    error: str | None = None
    log_key: str | None = None  # MinIO object key of the saved run log (kept also for failed/cancelled runs)
    log_url: str | None = None  # signed GET URL of the log, filled on read
    geometry_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")  # hash of the mesh bound at enqueue time (None for primitives)
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)


# ---------------------------------------------------------------- result
class ForceSample(_Base):
    step: int = Field(ge=0)
    cd: FiniteFloat
    cl: FiniteFloat


class SliceKeys(_Base):
    field: str
    axis: Literal["x", "y", "z"]
    header_key: str  # JSON header object
    data_key: str  # little-endian Float32 payload


class ArtifactKeys(_Base):
    """MinIO object keys (30-day lifecycle expiry)."""

    slices: list[SliceKeys] = Field(default_factory=list)
    surface_cp: str | None = None
    force_history: str | None = None
    vtk_internal: str | None = None
    vtk_surface: str | None = None
    log: str | None = None


class SliceLinks(_Base):
    """Server binary slice = JSON header (shape, axis, bounds, field, units) + Float32 payload."""

    field: str
    axis: Literal["x", "y", "z"]
    header_url: str
    data_url: str


class ArtifactLinks(_Base):
    """Signed MinIO GET URLs, regenerated on every read. Only links, never data arrays."""

    slices: list[SliceLinks] = Field(default_factory=list)
    surface_cp_url: str | None = None  # GLB with per-vertex _CP attribute
    force_history_url: str | None = None  # CSV: step,cd,cl,cs
    vtk_url: str | None = None  # internal field .vtu
    vtk_surface_url: str | None = None  # model surface with Cp .vtp
    log_url: str | None = None


class Result(_Base):
    run_id: UUID
    cd: FiniteFloat | None = None
    cl: FiniteFloat | None = None
    step: int = Field(default=0, ge=0)
    # Short tail of the force history for quick display; full history is an artifact.
    history_tail: list[ForceSample] = Field(default_factory=list, max_length=1000)
    artifact_keys: ArtifactKeys = Field(default_factory=ArtifactKeys)
    artifacts: ArtifactLinks = Field(default_factory=ArtifactLinks)
    created_at: datetime = Field(default_factory=_now)


# ---------------------------------------------------------------- WS events
class RunEvent(_Base):
    """Small event sent over WS /ws/runs/{id} (Redis pub/sub). Scalars and short lists only."""

    type: Literal["run_event"] = "run_event"
    run_id: UUID
    status: RunStatus
    stage: str | None = None
    progress: float = Field(ge=0.0, le=1.0)
    step: int = Field(ge=0)
    # Initial residuals of the latest iteration, e.g. {"Ux": 1e-3, "p": 5e-2, "omega": 1e-4}.
    residuals: dict[str, float] | None = None
    cd: float | None = None
    cl: float | None = None
    log_tail: list[str] = Field(default_factory=list, max_length=20)  # last log lines (each truncated)
    error: str | None = None
