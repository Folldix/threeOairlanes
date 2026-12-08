import math
import re
import uuid

import numpy as np
import pytest

from app.config import Settings
from app.models import Case, CaseCreate
from app.storage import S3Storage
from worker import foam_config
from worker.forces import parse_force_coeffs, to_csv
from worker.glb import read_glb_json, write_glb_with_cp
from worker.residuals import SimpleFoamLogParser
from worker.runner import ContainerSpec, DockerRunner

from .conftest import CASE_BODY
from .fakes import FORCE_DAT, SOLVER_LOG


def make_case(**over) -> Case:
    body = {**CASE_BODY, **over}
    return Case(project_id=uuid.uuid4(), **CaseCreate(**body).model_dump())


# ---------------------------------------------------------------- templates
def test_render_cylinder_case_key_fields():
    fc = foam_config.render_case(make_case())
    assert set(fc.files) == set(foam_config.CASE_FILES) - {"system/surfaceFeatureExtractDict"}
    snappy = fc.files["system/snappyHexMeshDict"]
    assert re.search(r"type\s+searchableCylinder;", snappy) and "radius  0.05;" in snappy
    assert "wakeBox" in snappy and "locationInMesh" in snappy and "level (2 3);" in snappy
    block = fc.files["system/blockMeshDict"]
    assert "(400 200 1)" in block and "(-0.6 -0.5 -0.05)" in block and "(1.4 0.5 0.05)" in block  # x in [-0.3L, 0.7L]
    cd = fc.files["system/controlDict"]
    assert re.search(r"endTime\s+300;", cd) and re.search(r"writeInterval\s+10;", cd) and re.search(r"magUInf\s+10;", cd)
    assert re.search(r"lRef\s+0.1;", cd) and re.search(r"Aref\s+0.01;", cd) and re.search(r"dragDir\s+\(1 0 0\);", cd) and re.search(r"liftDir\s+\(0 1 0\);", cd)
    assert 'patches         ("model.*");' in cd and "type            forceCoeffs;" in cd
    assert "kOmegaSST" in fc.files["constant/turbulenceProperties"]
    assert "uniform (10 0 0)" in fc.files["0.orig/U"] and "omegaWallFunction" in fc.files["0.orig/omega"]
    assert "kqRWallFunction" in fc.files["0.orig/k"] and "nutkWallFunction" in fc.files["0.orig/nut"]
    k = 1.5 * (0.01 * 10) ** 2
    assert f"uniform {k:.10g}" in fc.files["0.orig/k"]
    assert "1.516e-05" in fc.files["constant/transportProperties"]
    assert "bounded Gauss linearUpwind" in fc.files["system/fvSchemes"] and "SIMPLE" in fc.files["system/fvSolution"]


def test_render_mesh_case_has_features_and_stl():
    body = {**CASE_BODY, "domain": {"mode": "3d", "size_x": 2, "size_y": 1, "size_z": 1, "nx": 40, "ny": 20, "nz": 20},
            "geometry": {"kind": "mesh", "geometry_id": str(uuid.uuid4())}}
    fc = foam_config.render_case(Case(project_id=uuid.uuid4(), **CaseCreate(**body).model_dump()), stl_bbox=((-.1, -.1, -.1), (.1, .1, .1)))
    s = fc.files["system/snappyHexMeshDict"]
    assert 'file "model.stl";' in s and 'file "model.eMesh"; level 3;' in s and "explicitFeatureSnap true;" in s
    assert "model.stl" in fc.files["system/surfaceFeatureExtractDict"]


def test_render_sphere_and_angles():
    case = make_case(geometry={"kind": "sphere", "diameter": 0.2},
                     domain={"mode": "3d", "size_x": 4, "size_y": 2, "size_z": 2, "nx": 40, "ny": 20, "nz": 20},
                     flow={"inlet_velocity": 20, "angle_of_attack_deg": 10, "sideslip_deg": 0})
    fc = foam_config.render_case(case)
    assert "searchableSphere" in fc.files["system/snappyHexMeshDict"]
    a = math.radians(10)
    assert fc.drag_dir == pytest.approx((math.cos(a), math.sin(a), 0))  # alpha > 0: flow from below (+y)
    assert fc.lift_dir == pytest.approx((-math.sin(a), math.cos(a), 0))
    assert abs(sum(x * y for x, y in zip(fc.drag_dir, fc.lift_dir))) < 1e-12
    assert f"uniform ({20 * math.cos(a):.10g} {20 * math.sin(a):.10g} 0)" in fc.files["0.orig/U"]


def test_flow_directions_sideslip_and_degenerate():
    d, l, _s = foam_config.flow_directions(0, 15)
    assert d == pytest.approx((math.cos(math.radians(15)), 0, -math.sin(math.radians(15)))) and l == pytest.approx((0, 1, 0))  # beta > 0: wind from +z
    d, l, _s = foam_config.flow_directions(90, 0)  # freestream along -y: lift falls back to x
    assert abs(sum(x * y for x, y in zip(d, l))) < 1e-9 and abs(math.hypot(*l) - 1) < 1e-9


def test_sideslip_rejected_in_2d():
    with pytest.raises(ValueError):
        CaseCreate(**{**CASE_BODY, "flow": {"inlet_velocity": 10, "sideslip_deg": 5}})


def test_body_fit_and_cell_limit():
    with pytest.raises(foam_config.CaseConfigError):
        foam_config.render_case(make_case(geometry={"kind": "cylinder", "diameter": 2.0}))
    with pytest.raises(foam_config.CaseConfigError):
        foam_config.render_case(make_case(geometry={"kind": "cylinder", "diameter": 0.1, "center": [-5, 0, 0]}))
    big = make_case(domain={"mode": "3d", "size_x": 2, "size_y": 1, "size_z": 1, "nx": 4096, "ny": 4096, "nz": 4096})
    with pytest.raises(foam_config.CaseConfigError):
        foam_config.render_case(big)


# ---------------------------------------------------------------- residuals
def test_residual_parser():
    p = SimpleFoamLogParser()
    snaps = []
    for t in (1, 2, 3):
        for ln in SOLVER_LOG.format(t=t, r=f"{1 / t:.3g}").splitlines():
            s = p.feed(ln)
            if s:
                snaps.append(s)
    assert [s.iteration for s in snaps] == [1, 2, 3]
    assert snaps[1].residuals == {"Ux": 0.5, "Uy": 0.5, "p": 0.1, "omega": 0.01, "k": 0.02}
    assert p.iteration == 3


def test_residual_parser_flushes_on_next_time_and_convergence():
    p = SimpleFoamLogParser()
    lines = ["Time = 7s", "smoothSolver:  Solving for Ux, Initial residual = 1.5e-05, Final residual = 1e-09, No Iterations 1",
             "Time = 8s", "GAMG:  Solving for p, Initial residual = 2e-06, Final residual = 1e-9, No Iterations 1",
             "SIMPLE solution converged in 8 iterations"]
    out = [s for s in (p.feed(l) for l in lines) if s]
    assert [(s.iteration, s.residuals) for s in out] == [(7, {"Ux": 1.5e-05}), (8, {"p": 2e-06})]
    assert p.converged_at == 8
    assert p.feed("Courant Number mean: 0 max: 0") is None and p.feed("garbage Time = x") is None


def test_residual_parser_ignores_header_and_handles_nan():
    p = SimpleFoamLogParser()
    assert p.feed("Solving for Ux, Initial residual = 1, Final...") is None  # before first Time
    p.feed("Time = 1")
    p.feed("smoothSolver:  Solving for p, Initial residual = nan, Final residual = nan, No Iterations 0")
    s = p.feed("ExecutionTime = 1 s")
    from worker.residuals import finite_residuals
    assert math.isnan(s.residuals["p"]) and finite_residuals(s.residuals) == {}


# ---------------------------------------------------------------- forces / glb
def test_force_coeffs_parse_and_csv():
    rows = parse_force_coeffs(FORCE_DAT)
    assert [r["step"] for r in rows] == [1, 2, 3] and rows[0]["cd"] == 1.5 and rows[2]["cl"] == 0.05
    assert to_csv(rows).splitlines()[:2] == ["step,cd,cl,cs", "1,1.5,0.1,"]
    assert parse_force_coeffs("no header\n1 2 3") == []


def test_glb_has_cp_vertex_attribute():
    import struct
    pts = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]], dtype=np.float32)
    tris = np.array([[0, 1, 2], [1, 3, 2]], dtype=np.uint32)
    cp = np.array([1.0, -2.0, 0.5, np.nan], dtype=np.float32)
    glb = write_glb_with_cp(pts, tris, cp)
    assert len(glb) % 4 == 0
    j = read_glb_json(glb)
    prim = j["meshes"][0]["primitives"][0]
    assert prim["attributes"] == {"POSITION": 1, "_CP": 2} and j["accessors"][2]["count"] == 4
    assert j["accessors"][2]["min"] == [-2.0] and j["accessors"][2]["max"] == [1.0]
    jlen = struct.unpack_from("<I", glb, 12)[0]
    binoff = 20 + jlen + 8
    got = np.frombuffer(glb, dtype="<f4", count=4, offset=binoff + 6 * 4 + 12 * 4)
    assert got.tolist() == [1.0, -2.0, 0.5, 0.0]
    with pytest.raises(ValueError):
        write_glb_with_cp(pts, tris, cp[:3])


# ---------------------------------------------------------------- docker runner / s3
class _FakeContainer:
    def __init__(self):
        self.killed = False

    def logs(self, **kw):
        yield b"line1\nli"
        yield b"ne2\n"

    def wait(self):
        return {"StatusCode": 0}

    def kill(self):
        self.killed = True

    def remove(self, force=False):
        self.removed = True


class _FakeDocker:
    def __init__(self):
        self.kwargs = None
        self.container = _FakeContainer()
        self.containers = self

    def run(self, image, **kw):
        self.image, self.kwargs = image, kw
        return self.container


def test_docker_runner_hardening_flags():
    client = _FakeDocker()
    r = DockerRunner(client=client)
    lines = []
    spec = ContainerSpec(name="n", run_id="rid", image="img:1", script="blockMesh", workdir="/work/x", timeout_s=60, cpus=2, memory="4g")
    res = r.run(spec, lines.append, lambda: False)
    assert res.ok and lines == ["line1", "line2"]
    kw = client.kwargs
    assert kw["network_mode"] == "none" and kw["nano_cpus"] == 2_000_000_000 and kw["mem_limit"] == "4g" and kw["memswap_limit"] == "4g"
    assert kw["cap_drop"] == ["ALL"] and "no-new-privileges" in kw["security_opt"] and kw["detach"] is True
    with pytest.raises(ValueError):
        r.run(ContainerSpec(name="n", run_id="r", image="i", script="x", workdir="/w", timeout_s=1, network_mode="bridge"), lines.append, lambda: False)


def test_s3_presigned_urls_offline():
    cfg = Settings()
    cfg.s3_public_endpoint, cfg.s3_endpoint, cfg.s3_bucket = "http://localhost:9000", "http://minio:9000", "aerotunnel"
    st = S3Storage(cfg)
    put = st.presign_put("geometries/abc/source.stl", content_type="model/stl", expires=900)
    assert put.startswith("http://localhost:9000/aerotunnel/geometries/abc/source.stl?") and "X-Amz-Signature=" in put and "X-Amz-Expires=900" in put
    get = st.presign_get("runs/1/logs/run.log")
    assert "X-Amz-Expires=3600" in get
