"""OpenFOAM case generation from a Case (Jinja2 templates). Pure functions, no I/O besides template loading."""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, StrictUndefined

from app.models import Case, CylinderPrimitive, DomainMode, GeometryRef, SpherePrimitive

TEMPLATE_DIR = Path(__file__).parent / "templates"

# output path (relative to the case dir) -> template
CASE_FILES = {
    "system/blockMeshDict": "system/blockMeshDict.j2",
    "system/snappyHexMeshDict": "system/snappyHexMeshDict.j2",
    "system/surfaceFeatureExtractDict": "system/surfaceFeatureExtractDict.j2",
    "system/controlDict": "system/controlDict.j2",
    "system/fvSchemes": "system/fvSchemes.j2",
    "system/fvSolution": "system/fvSolution.j2",
    "constant/turbulenceProperties": "constant/turbulenceProperties.j2",  # ESI v2406 name (openfoam.org: momentumTransport)
    "constant/transportProperties": "constant/transportProperties.j2",
    "0.orig/U": "zero/U.j2",
    "0.orig/p": "zero/p.j2",
    "0.orig/k": "zero/k.j2",
    "0.orig/omega": "zero/omega.j2",
    "0.orig/nut": "zero/nut.j2",
}

Vec = tuple[float, float, float]


class CaseConfigError(ValueError):
    pass


def _num(x: float) -> str:
    return f"{x + 0.0:.10g}"  # +0.0 turns -0.0 into 0


def _vec(v) -> str:
    return "(" + " ".join(_num(float(c)) for c in v) + ")"


def _env() -> Environment:
    env = Environment(loader=FileSystemLoader(str(TEMPLATE_DIR)), undefined=StrictUndefined, keep_trailing_newline=True,
                      trim_blocks=True, lstrip_blocks=False, autoescape=False)
    env.filters["num"] = _num
    env.filters["vec"] = _vec
    return env


@dataclass(frozen=True)
class Body:
    kind: str  # mesh | cylinder | sphere
    bbox_min: Vec
    bbox_max: Vec
    center: Vec
    radius: float | None = None
    point1: Vec | None = None
    point2: Vec | None = None
    spans_z: bool = False  # infinite along z (2D cylinder): z extent is not checked against the domain


@dataclass(frozen=True)
class Domain:
    xmin: float; xmax: float; ymin: float; ymax: float; zmin: float; zmax: float
    nx: int; ny: int; nz: int


@dataclass
class FoamCase:
    files: dict[str, str] = field(default_factory=dict)
    domain: Domain | None = None
    body: Body | None = None
    drag_dir: Vec = (1, 0, 0)
    lift_dir: Vec = (0, 1, 0)
    side_dir: Vec = (0, 0, 1)


def domain_of(case: Case) -> Domain:
    """Tunnel box: x in [-0.3 Lx, 0.7 Lx] (body near the inlet side), y and z centred on 0."""
    d = case.domain
    return Domain(-0.3 * d.size_x, 0.7 * d.size_x, -d.size_y / 2, d.size_y / 2, -d.size_z / 2, d.size_z / 2, d.nx, d.ny, d.nz)


def flow_directions(alpha_deg: float, beta_deg: float) -> tuple[Vec, Vec, Vec]:
    """(dragDir, liftDir, sideDir) of the wind axes. SAME convention as the client
    (crates/geometry/src/transform.rs: flow_direction / lift_direction / side_direction).

    Body frame: x streamwise, y up, z span. With a = alpha, b = beta (radians):
        d = (cos a cos b, sin a, -cos a sin b)     freestream direction (inlet U = |U| d)
        l = normalize(y - (y.d) d)                 lift: perpendicular to d, in the (d, y) plane, +y side
        s = d x l                                  side force (= +z at a = b = 0)
    alpha > 0: the flow comes from below (+y component, positive lift along +y);
    beta > 0: the wind comes from +z (the flow has a -z component).
    Degenerate d || y (|alpha| = 90): l = -x, like the client.
    """
    a, b = math.radians(alpha_deg), math.radians(beta_deg)
    d = (math.cos(a) * math.cos(b), math.sin(a), -math.cos(a) * math.sin(b))
    l = (-d[1] * d[0], 1.0 - d[1] * d[1], -d[1] * d[2])
    n = math.sqrt(sum(c * c for c in l))
    lift: Vec = (l[0] / n, l[1] / n, l[2] / n) if n >= 1e-6 else (-1.0, 0.0, 0.0)
    side: Vec = (d[1] * lift[2] - d[2] * lift[1], d[2] * lift[0] - d[0] * lift[2], d[0] * lift[1] - d[1] * lift[0])
    return d, lift, side


def body_for(case: Case, stl_bbox: tuple[Vec, Vec] | None, dom: Domain) -> Body:
    """stl_bbox: bounding box of the (already scaled and centred) STL, in metres."""
    g = case.geometry
    if isinstance(g, GeometryRef):
        if stl_bbox is None:
            raise CaseConfigError("mesh geometry requires the STL bounding box")
        lo, hi = stl_bbox
        return Body("mesh", lo, hi, tuple((a + b) / 2 for a, b in zip(lo, hi)))  # type: ignore[arg-type]
    c = tuple(g.center) if g.center is not None else (0.0, 0.0, 0.0)
    r = g.diameter / 2
    if isinstance(g, CylinderPrimitive):
        spans = g.length is None
        z_lo = dom.zmin - 0.1 * (dom.zmax - dom.zmin) if spans else c[2] - g.length / 2
        z_hi = dom.zmax + 0.1 * (dom.zmax - dom.zmin) if spans else c[2] + g.length / 2
        return Body("cylinder", (c[0] - r, c[1] - r, z_lo), (c[0] + r, c[1] + r, z_hi), c, r,  # type: ignore[arg-type]
                    (c[0], c[1], z_lo), (c[0], c[1], z_hi), spans)
    assert isinstance(g, SpherePrimitive)
    return Body("sphere", (c[0] - r, c[1] - r, c[2] - r), (c[0] + r, c[1] + r, c[2] + r), c, r)  # type: ignore[arg-type]


def check_body_fits(body: Body, dom: Domain, margin: float = 0.02) -> None:
    lo, hi = body.bbox_min, body.bbox_max
    dx, dy, dz = dom.xmax - dom.xmin, dom.ymax - dom.ymin, dom.zmax - dom.zmin
    errs = []
    if lo[0] <= dom.xmin + margin * dx or hi[0] >= dom.xmax - margin * dx:
        errs.append("x")
    if lo[1] <= dom.ymin + margin * dy or hi[1] >= dom.ymax - margin * dy:
        errs.append("y")
    if not body.spans_z and (lo[2] <= dom.zmin + margin * dz or hi[2] >= dom.zmax - margin * dz):
        errs.append("z")
    if errs:
        raise CaseConfigError(f"model does not fit inside the tunnel along {'/'.join(errs)} (keep a {margin:.0%} margin to the walls)")


def render_case(case: Case, body: Body | None = None, stl_bbox: tuple[Vec, Vec] | None = None) -> FoamCase:
    dom = domain_of(case)
    if dom.nx * dom.ny * dom.nz > 20_000_000:
        raise CaseConfigError("base mesh exceeds 20M cells")
    body = body or body_for(case, stl_bbox, dom)
    check_body_fits(body, dom)
    drag, lift, side = flow_directions(case.flow.angle_of_attack_deg, case.flow.sideslip_deg)
    U = case.flow.inlet_velocity
    nu = case.flow.kinematic_viscosity
    k = 1.5 * (case.flow.turbulence_intensity * U) ** 2
    nut = 10.0 * nu  # viscosity ratio 10 at the inlet
    omega = k / nut
    level = case.solver.mesh_refinement_level
    extents = [h - l for l, h in zip(body.bbox_min, body.bbox_max)]
    bw = max(extents[:2] if body.spans_z else extents)
    wake_min = (max(dom.xmin, body.bbox_min[0] - 0.2 * bw), max(dom.ymin, body.center[1] - 0.75 * bw), max(dom.zmin, body.center[2] - 0.75 * bw))
    wake_max = (min(dom.xmax, body.bbox_max[0] + 4 * bw), min(dom.ymax, body.center[1] + 0.75 * bw), min(dom.zmax, body.center[2] + 0.75 * bw))
    if body.spans_z:
        wake_min, wake_max = (wake_min[0], wake_min[1], dom.zmin), (wake_max[0], wake_max[1], dom.zmax)
    location = (dom.xmin + 0.5 * (body.bbox_min[0] - dom.xmin) + 1.37e-4, 0.0317 * (dom.ymax - dom.ymin) + 2.1e-4, 0.0211 * (dom.zmax - dom.zmin) + 3.3e-4)
    ctx = dict(
        d=dom, b=body, level=level, location=location, wake={"min": wake_min, "max": wake_max},
        end_time=case.solver.max_steps, force_interval=case.solver.force_read_interval,
        flow=dict(mag_u=U, free_y=abs(drag[1]) > 1e-9, free_z=abs(drag[2]) > 1e-9, u=tuple(U * c for c in drag), nu=nu, k=k, omega=omega, nut=nut),
        force=dict(cofr=body.center, drag_dir=drag, lift_dir=lift, side_dir=side, l_ref=case.reference.length, a_ref=case.reference.area),
    )
    env = _env()
    files = {out: env.get_template(tpl).render(**ctx) for out, tpl in CASE_FILES.items()}
    if body.kind != "mesh":
        files.pop("system/surfaceFeatureExtractDict")
    return FoamCase(files=files, domain=dom, body=body, drag_dir=drag, lift_dir=lift, side_dir=side)
