import hashlib
import uuid

import pytest

from app.events import InMemoryEventBus
from app.models import Case, CaseCreate, Project, Run, RunStatus, SolverBackendKind
from app.repository import InMemoryRepository
from app.storage import MemoryStorage, geometry_key
from worker import pipeline
from worker.config import WorkerSettings
from worker.glb import read_glb_json

from .conftest import CASE_BODY
from .fakes import FakeRunner
from .helpers import cube_stl


def make(tmp_path, runner_kwargs=None, case_body=None, geometry=False):
    repo, storage, bus = InMemoryRepository(), MemoryStorage(), InMemoryEventBus()
    sha = None
    p = repo.add_project(Project(name="P"))
    body = dict(case_body or CASE_BODY)
    if geometry:
        from app.models import Geometry, GeometryStatus
        stl = cube_stl(0.2)
        sha = hashlib.sha256(stl).hexdigest()
        g = repo.add_geometry(Geometry(project_id=p.id, name="cube", size_bytes=len(stl), status=GeometryStatus.valid, sha256=sha))
        storage.put_bytes(geometry_key(g.id, sha), stl)
        body["geometry"] = {"kind": "mesh", "geometry_id": str(g.id)}
        body["domain"] = {"mode": "3d", "size_x": 2, "size_y": 1, "size_z": 1, "nx": 40, "ny": 20, "nz": 20}
    case = repo.add_case(Case(project_id=p.id, **CaseCreate(**body).model_dump()))
    run = repo.add_run(Run(case_id=case.id, backend=SolverBackendKind.openfoam, geometry_sha256=sha if geometry else None))
    cfg = WorkerSettings()
    cfg.work_dir = str(tmp_path)
    runner = FakeRunner(bus=bus, **(runner_kwargs or {}))
    deps = pipeline.Deps(repo=repo, storage=storage, bus=bus, runner=runner, cfg=cfg, event_interval=0)
    return deps, run, runner


def statuses(deps):
    return [ev["status"] for _, ev in deps.bus.published]


def test_happy_path_2d_cylinder(tmp_path):
    deps, run, runner = make(tmp_path)
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.done and out.progress == 1.0 and out.step == 3
    # transitions are published in order
    seq = statuses(deps)
    order = ["queued", "meshing", "solving", "postprocessing", "done"]
    collapsed = [s for i, s in enumerate(seq) if i == 0 or s != seq[i - 1]]
    assert collapsed == order[1:]
    # stages executed in order, all with network_mode none and resource limits
    assert [c.name.rsplit("-", 1)[-1] for c in runner.calls] == ["blockMesh", "snappyHexMesh", "simpleFoam", "pvpython"]
    assert all(c.network_mode == "none" and c.cpus > 0 and c.memory for c in runner.calls)
    assert 0 < runner.calls[0].timeout_s <= deps.cfg.run_timeout_s
    # residuals streamed
    solving = [ev for _, ev in deps.bus.published if ev["status"] == "solving" and ev["residuals"]]
    assert solving and set(solving[-1]["residuals"]) >= {"Ux", "p", "omega", "k"} and solving[-1]["step"] == 3
    # result + artifacts
    res = deps.repo.get_result(run.id)
    assert res.cd == pytest.approx(1.30) and res.cl == pytest.approx(0.05) and res.step == 3 and len(res.history_tail) == 3
    k = res.artifact_keys
    assert [s.axis for s in k.slices] == ["z"]  # 2D: single mid-plane slice
    for key in (k.slices[0].header_key, k.slices[0].data_key, k.surface_cp, k.force_history, k.vtk_internal, k.vtk_surface, k.log):
        assert key in deps.storage.objects, key
    assert k.surface_cp == f"runs/{run.id}/surface/model_cp.glb" and k.log == f"runs/{run.id}/logs/run.log"
    glb = read_glb_json(deps.storage.objects[k.surface_cp])
    assert glb["meshes"][0]["primitives"][0]["attributes"]["_CP"] == 2
    assert deps.storage.objects[k.force_history].decode().splitlines()[0] == "step,cd,cl,cs"
    assert out.log_key == k.log and b"fake simpleFoam start" in deps.storage.objects[k.log]
    final = deps.bus.published[-1][1]
    assert final["status"] == "done" and final["cd"] == pytest.approx(1.30)
    assert not (tmp_path / str(run.id)).exists()  # work dir cleaned up


def test_happy_path_3d_mesh_geometry(tmp_path):
    deps, run, runner = make(tmp_path, geometry=True)
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.done
    assert [c.name.rsplit("-", 1)[-1] for c in runner.calls] == ["blockMesh", "surfaceFeatureExtract", "snappyHexMesh", "simpleFoam", "pvpython"]
    assert sorted(s.axis for s in deps.repo.get_result(run.id).artifact_keys.slices) == ["x", "y", "z"]


@pytest.mark.parametrize("stage,expected", [("blockMesh", "meshing"), ("snappyHexMesh", "meshing"), ("simpleFoam", "solving"), ("pvpython", "postprocessing")])
def test_failure_keeps_log_and_status(tmp_path, stage, expected):
    deps, run, runner = make(tmp_path, dict(fail_stage=stage))
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.failed and f"{stage} failed" in out.error
    assert expected in statuses(deps)
    log = deps.storage.objects[out.log_key].decode()  # log is saved for failed runs too
    assert "FOAM FATAL ERROR: boom" in log or stage == "pvpython" and "boom" in log
    assert deps.repo.get_result(run.id) is None
    assert deps.bus.published[-1][1]["status"] == "failed" and runner.stopped


def test_timeout_fails(tmp_path):
    deps, run, _ = make(tmp_path, dict(timeout_stage="simpleFoam"))
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.failed and "timed out" in out.error


def test_cancel_during_solve(tmp_path):
    deps, run, runner = make(tmp_path, dict(cancel_at="simpleFoam", iterations=5))
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.cancelled
    assert "pvpython" not in [c.name.rsplit("-", 1)[-1] for c in runner.calls]
    assert b"cancelled by user" in deps.storage.objects[out.log_key] and runner.stopped
    assert deps.bus.published[-1][1]["status"] == "cancelled"


def test_already_cancelled_run_is_not_started(tmp_path):
    deps, run, runner = make(tmp_path)
    deps.repo.save_run(run.model_copy(update={"status": RunStatus.cancelled}))
    assert pipeline.execute_run(run.id, deps).status is RunStatus.cancelled
    assert runner.calls == []


def test_deadline_enforced(tmp_path):
    deps, run, runner = make(tmp_path)
    deps.cfg.run_timeout_s = 0
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.failed and "time limit" in out.error and runner.calls == []


def test_body_outside_tunnel_fails_in_prepare(tmp_path):
    body = dict(CASE_BODY, geometry={"kind": "cylinder", "diameter": 5.0})
    deps, run, runner = make(tmp_path, case_body=body)
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.failed and "does not fit" in out.error and runner.calls == []


def test_verify_slice_detects_size_mismatch(tmp_path):
    import json
    h, d = tmp_path / "a.json", tmp_path / "a.bin"
    h.write_text(json.dumps({"field": "Umag", "units": "m/s", "axis": "z", "shape": [2, 2], "bounds": [0, 1, 0, 1], "dtype": "float32"}))
    d.write_bytes(b"\0" * 15)
    with pytest.raises(pipeline.PipelineError):
        pipeline.verify_slice(h, d)
    d.write_bytes(b"\0" * 16)
    assert pipeline.verify_slice(h, d)["field"] == "Umag"
