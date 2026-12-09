"""Stage 3 / step 2: angle convention, geometry hashing, ASCII-STL DoS, watchdog, reaper, atomic limit, retention."""
import hashlib
import math
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from app import main
from app.events import InMemoryEventBus
from app.models import Case, CaseCreate, Geometry, GeometryStatus, Project, Run, RunStatus, SolverBackendKind
from app.reaper import reap_orphans
from app.repository import InMemoryRepository
from app.sql_repository import SqlRepository
from app.stl import HashingReader, StlError, parse_stl_stream, validate_stl_stream
from app.storage import MemoryStorage, S3Storage, geometry_key, geometry_staging_key, geometry_upload_key, purge_expired
from worker import foam_config, pipeline
from worker.config import WorkerSettings
from worker.forces import parse_force_coeffs
from worker.runner import DockerRunner, ContainerSpec, watchdog_loop

from .conftest import CASE_BODY
from .fakes import FakeRunner
from .helpers import ascii_stl, cube_stl


# ======================================================================= angle convention (mirror of transform.rs)
def rs_flow_direction(alpha, beta):  # crates/geometry/src/transform.rs::flow_direction
    a, b = math.radians(alpha), math.radians(beta)
    return (math.cos(a) * math.cos(b), math.sin(a), -math.cos(a) * math.sin(b))


def rs_lift_direction(d):  # ::lift_direction
    dy = d[1]
    l = (-dy * d[0], 1.0 - dy * dy, -dy * d[2])
    n = math.sqrt(sum(c * c for c in l))
    return (-1.0, 0.0, 0.0) if n < 1e-6 else tuple(c / n for c in l)


def rs_side_direction(d, l):  # ::side_direction
    return (d[1] * l[2] - d[2] * l[1], d[2] * l[0] - d[0] * l[2], d[0] * l[1] - d[1] * l[0])


ANGLES = [(0, 0), (5, 0), (-5, 0), (0, 10), (0, -10), (10, 15), (-20, 30), (45, -45), (89, 0), (90, 0), (-90, 10)]


@pytest.mark.parametrize("alpha,beta", ANGLES)
def test_flow_directions_match_client_convention(alpha, beta):
    d, l, s = foam_config.flow_directions(alpha, beta)
    rd = rs_flow_direction(alpha, beta)
    rl = rs_lift_direction(rd)
    rsd = rs_side_direction(rd, rl)
    assert d == pytest.approx(rd, abs=1e-6) and l == pytest.approx(rl, abs=1e-6) and s == pytest.approx(rsd, abs=1e-6)
    assert math.isclose(math.hypot(*d), 1, abs_tol=1e-9) and math.isclose(math.hypot(*l), 1, abs_tol=1e-9)
    assert abs(sum(a * b for a, b in zip(d, l))) < 1e-9  # lift is perpendicular to the flow


def test_angle_sign_semantics():
    d, l, s = foam_config.flow_directions(0, 0)
    assert d == pytest.approx((1, 0, 0)) and l == pytest.approx((0, 1, 0)) and s == pytest.approx((0, 0, 1))
    d, l, _ = foam_config.flow_directions(10, 0)
    assert d[1] > 0 and l[1] > 0  # alpha > 0: flow from below, lift towards +y
    d, l, s = foam_config.flow_directions(0, 10)
    assert d[2] < 0 and l == pytest.approx((0, 1, 0)) and s[0] > 0  # beta > 0: wind from +z (flow has -z)


def _case(alpha, beta, mode="3d"):
    body = {**CASE_BODY, "geometry": {"kind": "sphere", "diameter": 0.2},
            "domain": {"mode": "3d", "size_x": 4, "size_y": 2, "size_z": 2, "nx": 40, "ny": 20, "nz": 20},
            "flow": {"inlet_velocity": 20, "angle_of_attack_deg": alpha, "sideslip_deg": beta}}
    return Case(project_id=uuid.uuid4(), **CaseCreate(**body).model_dump())


@pytest.mark.parametrize("alpha,beta", [(0, 0), (8, 0), (-6, 12)])
def test_rendered_case_uses_client_vectors(alpha, beta):
    fc = foam_config.render_case(_case(alpha, beta))
    d = rs_flow_direction(alpha, beta)
    l = rs_lift_direction(d)
    assert fc.drag_dir == pytest.approx(d) and fc.lift_dir == pytest.approx(l) and fc.side_dir == pytest.approx(rs_side_direction(d, l))

    def vec(text, key):
        import re
        m = re.search(rf"{key}\s+\(([^)]*)\);", text)
        return tuple(float(x) for x in m.group(1).split())

    cd = fc.files["system/controlDict"]
    assert vec(cd, "dragDir") == pytest.approx(d, abs=1e-8) and vec(cd, "liftDir") == pytest.approx(l, abs=1e-8)
    u = fc.files["0.orig/U"]
    inlet = [ln for ln in u.splitlines() if ln.strip().startswith("inlet")][0]
    import re
    got = tuple(float(x) for x in re.search(r"uniform \(([^)]*)\)", inlet).group(1).split())
    assert got == pytest.approx(tuple(20 * c for c in d), abs=1e-7)


def test_angled_flow_opens_side_walls_but_zero_angle_keeps_slip():
    flat = foam_config.render_case(_case(0, 0)).files
    assert "freestreamVelocity" not in flat["0.orig/U"] and "slip" in flat["0.orig/U"]
    tilted = foam_config.render_case(_case(8, 0)).files
    assert re_find(tilted["0.orig/U"], r'"\(ymin\|ymax\)" \{ type freestreamVelocity') and '"(zmin|zmax)" { type slip' in tilted["0.orig/U"]
    assert "freestreamPressure" in tilted["0.orig/p"] and "inletOutlet" in tilted["0.orig/k"].split("ymin")[1]
    yawed = foam_config.render_case(_case(0, 5)).files
    assert re_find(yawed["0.orig/U"], r'"\(zmin\|zmax\)" \{ type freestreamVelocity') and '"(ymin|ymax)" { type slip' in yawed["0.orig/U"]


def re_find(text, pat):
    import re
    return re.search(pat, text) is not None


def test_cs_sign_flipped_to_client_convention():
    dat = "# Time Cd Cs Cl\n1 1.0 0.25 0.5\n2 1.1 -0.5 0.6\n"
    rows = parse_force_coeffs(dat)
    assert [r["cs"] for r in rows] == [-0.25, 0.5] and rows[0]["cd"] == 1.0 and rows[1]["cl"] == 0.6


# ======================================================================= geometry hashing
def _geo(client, env, data=None):
    p = client.post("/api/projects", json={"name": "P"}).json()
    data = data or cube_stl()
    g = client.post("/api/geometries", json={"project_id": p["id"], "name": "cube", "size_bytes": len(data)}).json()["geometry"]
    env.storage.put_bytes(geometry_upload_key(g["id"]), data)
    return p, g, data


def test_complete_hashes_and_freezes_object(client, env):
    p, g, data = _geo(client, env)
    r = client.post(f"/api/geometries/{g['id']}/complete")
    assert r.status_code == 200, r.text
    sha = hashlib.sha256(data).hexdigest()
    assert r.json()["sha256"] == sha and sha in r.json()["source_url"]
    st = env.storage.objects
    assert st[geometry_key(g["id"], sha)] == data
    assert geometry_upload_key(g["id"]) not in st and geometry_staging_key(g["id"]) not in st  # nothing client-writable is left
    # the client re-PUTs to the (still signed) upload URL with other bytes and calls complete again: ignored, content frozen
    env.storage.put_bytes(geometry_upload_key(g["id"]), cube_stl(5.0))
    r2 = client.post(f"/api/geometries/{g['id']}/complete")
    assert r2.status_code == 200 and r2.json()["sha256"] == sha
    assert st[geometry_key(g["id"], sha)] == data and geometry_upload_key(g["id"]) not in st
    assert client.get(f"/api/geometries/{g['id']}").json()["sha256"] == sha


def test_invalid_upload_leaves_no_objects_and_no_hash(client, env):
    p, g, _ = _geo(client, env, cube_stl(drop_last=True))
    assert client.post(f"/api/geometries/{g['id']}/complete").status_code == 422
    assert not [k for k in env.storage.objects if k.startswith(f"geometries/{g['id']}/")]
    assert client.get(f"/api/geometries/{g['id']}").json()["sha256"] is None


def _case_with_geo(client, p, g):
    case = dict(CASE_BODY, geometry={"kind": "mesh", "geometry_id": g["id"]},
                domain={"mode": "3d", "size_x": 2, "size_y": 1, "size_z": 1, "nx": 40, "ny": 20, "nz": 20})
    return client.post(f"/api/projects/{p['id']}/cases", json=case).json()


def test_run_binds_geometry_hash(client, env):
    p, g, data = _geo(client, env)
    client.post(f"/api/geometries/{g['id']}/complete")
    c = _case_with_geo(client, p, g)
    r = client.post(f"/api/cases/{c['id']}/runs")
    assert r.status_code == 202 and r.json()["geometry_sha256"] == hashlib.sha256(data).hexdigest()
    # primitives have no hash
    prim = client.post(f"/api/projects/{p['id']}/cases", json=CASE_BODY).json()
    assert client.post(f"/api/cases/{prim['id']}/runs", headers={"X-User-Id": "u2"}).json()["geometry_sha256"] is None


def _pipeline(tmp_path, tamper=None, bind=True):
    repo, storage, bus = InMemoryRepository(), MemoryStorage(), InMemoryEventBus()
    p = repo.add_project(Project(name="P"))
    stl = cube_stl(0.2)
    sha = hashlib.sha256(stl).hexdigest()
    g = repo.add_geometry(Geometry(project_id=p.id, name="c", size_bytes=len(stl), status=GeometryStatus.valid, sha256=sha))
    storage.put_bytes(geometry_key(g.id, sha), tamper or stl)
    body = dict(CASE_BODY, geometry={"kind": "mesh", "geometry_id": str(g.id)},
                domain={"mode": "3d", "size_x": 2, "size_y": 1, "size_z": 1, "nx": 40, "ny": 20, "nz": 20})
    case = repo.add_case(Case(project_id=p.id, **CaseCreate(**body).model_dump()))
    run = repo.add_run(Run(case_id=case.id, backend=SolverBackendKind.openfoam, geometry_sha256=sha if bind else None))
    cfg = WorkerSettings()
    cfg.work_dir = str(tmp_path)
    cfg.heartbeat_interval_s = 0
    runner = FakeRunner(bus=bus)
    return pipeline.Deps(repo=repo, storage=storage, bus=bus, runner=runner, cfg=cfg, event_interval=0), run, runner


def test_worker_refuses_tampered_geometry(tmp_path):
    deps, run, runner = _pipeline(tmp_path, tamper=cube_stl(0.3))
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.failed and "integrity" in out.error and runner.calls == []


def test_worker_refuses_unbound_or_changed_hash(tmp_path):
    deps, run, runner = _pipeline(tmp_path, bind=False)
    assert pipeline.execute_run(run.id, deps).status is RunStatus.failed and runner.calls == []
    deps, run, runner = _pipeline(tmp_path)
    g = deps.repo._geometries[next(iter(deps.repo._geometries))]
    deps.repo.save_geometry(g.model_copy(update={"sha256": "0" * 64}))
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.failed and "hash" in out.error.lower()


def test_worker_accepts_matching_hash(tmp_path):
    deps, run, runner = _pipeline(tmp_path)
    assert pipeline.execute_run(run.id, deps).status is RunStatus.done


# ======================================================================= ASCII STL DoS
class Endless:
    """Infinite ASCII STL byte stream; records how much the parser consumed."""

    HEAD = b"solid x\nfacet normal 0 0 0\nouter loop\n"
    LINE = b"vertex 1.5 2.5 3.5\n"

    def __init__(self):
        self.bytes_read = 0

    def read(self, n=-1):
        n = 1 << 20 if n < 0 else n
        start = self.bytes_read
        out = bytearray()
        while len(out) < n:
            pos = start + len(out)
            if pos < len(self.HEAD):
                out += self.HEAD[pos:pos + n - len(out)]
            else:
                k = (pos - len(self.HEAD)) % len(self.LINE)
                out += self.LINE[k:k + n - len(out)]
        self.bytes_read += len(out)
        return bytes(out)


def test_ascii_parser_stops_early_on_triangle_limit():
    fp = Endless()
    rep = validate_stl_stream(fp, 10**12, max_bytes=10**13, max_triangles=1000)
    assert rep.ok is False and any("too many triangles" in e for e in rep.errors)
    assert fp.bytes_read < 3 * (1 << 20)  # a couple of chunks, nowhere near the declared 1 TB


def test_ascii_parser_memory_is_bounded_by_limit():
    tris = np.zeros((500, 3, 3), dtype=np.float32) + np.arange(500)[:, None, None]
    data = ascii_stl(tris)
    t, enc = parse_stl_stream(__import__("io").BytesIO(data), len(data), max_triangles=500)
    assert enc == "ascii" and len(t) == 500
    rep = validate_stl_stream(__import__("io").BytesIO(data), len(data), max_bytes=10**9, max_triangles=499)
    assert not rep.ok and "too many triangles" in rep.errors[0]


def test_binary_count_checked_before_body_is_read():
    import io
    data = cube_stl()
    reader = HashingReader(io.BytesIO(data))
    rep = validate_stl_stream(reader, len(data), max_bytes=10**9, max_triangles=5)
    assert not rep.ok and rep.triangles == 12 and reader.bytes_read == 84


def test_overlong_line_and_garbage_rejected():
    import io
    blob = b"solid " + b"x" * 300_000
    assert not validate_stl_stream(io.BytesIO(blob), len(blob), max_bytes=10**9, max_triangles=10).ok
    junk = b"solid t\nfacet\nvertex a b c\n"
    rep = validate_stl_stream(io.BytesIO(junk), len(junk), max_bytes=10**9, max_triangles=10)
    assert not rep.ok and "non-numeric" in rep.errors[0]
    with pytest.raises(StlError):
        parse_stl_stream(io.BytesIO(b"hello world" * 20), 220)


def test_hashing_reader_covers_whole_object_after_early_stop():
    import io
    data = b"solid t\n" + b"vertex 1 2 3\n" * 100
    r = HashingReader(io.BytesIO(data))
    r.read(10)
    r.drain()
    assert r.hexdigest() == hashlib.sha256(data).hexdigest()


# ======================================================================= watchdog
def _run_watchdog(should_cancel, timeout_s=30.0, kill=None, **kw):
    done, state, killed = threading.Event(), {"timed_out": False, "cancelled": False}, []
    kill = kill or (lambda: killed.append(1))
    t = threading.Thread(target=watchdog_loop, args=(done, timeout_s, should_cancel, kill, state),
                         kwargs=dict(interval=0.01, backoff_base=1.5, max_backoff=0.05, **kw), daemon=True)
    t.start()
    return t, done, state, killed


def test_watchdog_survives_redis_errors_then_cancels():
    calls = {"n": 0}

    def flaky():
        calls["n"] += 1
        if calls["n"] <= 4:
            raise ConnectionError("redis down")
        return True

    t, done, state, killed = _run_watchdog(flaky)
    t.join(5)
    assert not t.is_alive() and state == {"timed_out": False, "cancelled": True} and killed == [1] and calls["n"] == 5


def test_watchdog_timeout_works_even_if_redis_is_down():
    def down():
        raise ConnectionError("redis down")

    t, done, state, killed = _run_watchdog(down, timeout_s=0.2)
    t.join(5)
    assert not t.is_alive() and state["timed_out"] and not state["cancelled"] and killed == [1]


def test_watchdog_retries_kill_and_stops_when_done():
    attempts = []

    def kill():
        attempts.append(1)
        if len(attempts) < 3:
            raise RuntimeError("docker busy")

    t, done, state, _ = _run_watchdog(lambda: True, kill=kill)
    t.join(5)
    assert len(attempts) == 3 and state["cancelled"]
    t2, done2, state2, killed2 = _run_watchdog(lambda: False)
    done2.set()
    t2.join(2)
    assert not t2.is_alive() and killed2 == []


# ======================================================================= reaper / heartbeat / limit
NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)


def _run(repo, status, age_min, user="u"):
    r = Run(case_id=uuid.uuid4(), backend=SolverBackendKind.openfoam, user_id=user, status=status, stage="snappyHexMesh",
            updated_at=NOW - timedelta(minutes=age_min))
    return repo.add_run(r)


def test_reaper_fails_stale_active_runs_only():
    repo, bus = InMemoryRepository(), InMemoryEventBus()
    stale = _run(repo, RunStatus.meshing, 30)
    stale2 = _run(repo, RunStatus.postprocessing, 11)
    fresh = _run(repo, RunStatus.solving, 1)
    queued = _run(repo, RunStatus.queued, 600)
    done = _run(repo, RunStatus.done, 600)
    out = reap_orphans(repo, bus, stale_after=timedelta(minutes=10), now=NOW)
    assert {r.id for r in out} == {stale.id, stale2.id}
    for r in (stale, stale2):
        got = repo.get_run(r.id)
        assert got.status is RunStatus.failed and "orphaned" in got.error
    assert repo.get_run(fresh.id).status is RunStatus.solving and repo.get_run(queued.id).status is RunStatus.queued
    assert repo.get_run(done.id).status is RunStatus.done
    assert {ev["run_id"] for _, ev in bus.published} == {str(stale.id), str(stale2.id)} and all(ev["status"] == "failed" for _, ev in bus.published)


def test_reaper_uses_celery_liveness():
    repo = InMemoryRepository()
    hung = _run(repo, RunStatus.solving, 30)      # stale but task is still executing -> leave to the watchdog
    gone = _run(repo, RunStatus.meshing, 5)       # broker positively says no such task, silent > grace -> orphan
    young = _run(repo, RunStatus.meshing, 1)      # inside grace -> never judged by liveness
    verdicts = {str(hung.id): True, str(gone.id): False, str(young.id): False}
    out = reap_orphans(repo, stale_after=timedelta(minutes=10), alive=lambda rid: verdicts[rid], now=NOW)
    assert [r.id for r in out] == [gone.id]
    out = reap_orphans(repo, stale_after=timedelta(minutes=10), alive=lambda rid: None, now=NOW)  # unknown -> only staleness counts
    assert [r.id for r in out] == [hung.id]


def test_reaping_frees_the_active_run_slot(client, env):
    stale = _run(env.repo, RunStatus.meshing, 60, user="alice")
    case = client.post(f"/api/projects/{client.post('/api/projects', json={'name': 'P'}).json()['id']}/cases", json=CASE_BODY).json()
    assert client.post(f"/api/cases/{case['id']}/runs", headers={"X-User-Id": "alice"}).status_code == 409
    reap_orphans(env.repo, env.bus, stale_after=timedelta(minutes=10), now=NOW)
    assert env.repo.get_run(stale.id).status is RunStatus.failed
    assert client.post(f"/api/cases/{case['id']}/runs", headers={"X-User-Id": "alice"}).status_code == 202


def test_pipeline_heartbeats_during_silent_stages(tmp_path):
    deps, run, runner = _pipeline(tmp_path)
    saves = []
    orig = deps.repo.transition_run
    deps.repo.transition_run = lambda *a, **kw: (r := orig(*a, **kw)) and (saves.append(r.updated_at), r)[1]
    deps.event_interval = 3600.0  # progress events throttled completely: only heartbeats can persist updated_at
    pipeline.execute_run(run.id, deps)
    assert len(saves) > 6 and saves == sorted(saves)  # heartbeats are conditional UPDATEs (thread + container lines)


def test_add_run_if_under_limit_is_atomic_sqlite():
    repo = SqlRepository("sqlite+pysqlite:///:memory:")
    results = []

    def go():
        r = repo.add_run_if_under_limit(Run(case_id=uuid.uuid4(), backend=SolverBackendKind.openfoam, user_id="bob"), 1)
        results.append(r is not None)

    ts = [threading.Thread(target=go) for _ in range(12)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert results.count(True) == 1 and repo.count_active_runs("bob") == 1
    assert repo.add_run_if_under_limit(Run(case_id=uuid.uuid4(), backend=SolverBackendKind.openfoam, user_id="carol"), 1) is not None
    assert [r.user_id for r in repo.list_runs_by_status([RunStatus.queued])].count("bob") == 1


def test_add_run_if_under_limit_is_atomic_memory():
    repo, results = InMemoryRepository(), []

    def go():
        results.append(repo.add_run_if_under_limit(Run(case_id=uuid.uuid4(), backend=SolverBackendKind.openfoam, user_id="d"), 2) is not None)

    ts = [threading.Thread(target=go) for _ in range(20)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert results.count(True) == 2


# ======================================================================= retention
def test_purge_expired_deletes_only_old_objects():
    st = MemoryStorage()
    st.put_bytes("old", b"1")
    st.put_bytes("new", b"2")
    st.modified["old"] = datetime.now(timezone.utc) - timedelta(days=31)
    st.modified["new"] = datetime.now(timezone.utc) - timedelta(days=29)
    assert purge_expired(st, 30) == 1 and set(st.objects) == {"new"}


class _FakeS3:
    def __init__(self, applied=True):
        self.rules, self.applied = None, applied

    def head_bucket(self, Bucket):
        return {}

    def put_bucket_lifecycle_configuration(self, Bucket, LifecycleConfiguration):
        if self.applied:
            self.rules = LifecycleConfiguration["Rules"]

    def get_bucket_lifecycle_configuration(self, Bucket):
        if self.rules is None:
            from botocore.exceptions import ClientError
            raise ClientError({"Error": {"Code": "NoSuchLifecycleConfiguration"}}, "GetBucketLifecycleConfiguration")
        return {"Rules": self.rules}


def test_ensure_bucket_sets_and_verifies_30_day_rule():
    st = S3Storage()
    st._internal = _FakeS3()
    st.ensure_bucket()
    r = st._internal.rules[0]
    assert r["Status"] == "Enabled" and r["Expiration"]["Days"] == 30 and st.lifecycle_days() == 30
    st._internal = _FakeS3(applied=False)
    with pytest.raises(RuntimeError):
        st.ensure_bucket()


# ======================================================================= docker runner hardening
class _C:
    def __init__(self, name, labels):
        self.name, self.labels, self.removed = name, labels, False

    def remove(self, force=False):
        self.removed = True


class _Docker:
    def __init__(self, found=()):
        self.containers, self.found, self.kwargs = self, list(found), None

    def list(self, **kw):
        return self.found

    def run(self, image, **kw):
        self.kwargs = kw

        class K:
            def logs(self, **k):
                yield b"x\n"

            def wait(self):
                return {"StatusCode": 0}

            def kill(self):
                pass

            def remove(self, force=False):
                pass

        return K()


def test_runner_mounts_only_run_subdir_readonly_rootfs_and_labels():
    d = _Docker()
    DockerRunner(client=d).run(ContainerSpec(name="aerotunnel-r-simpleFoam", run_id="r", image="i", script="s", workdir="/work/r", timeout_s=5),
                               lambda _l: None, lambda: False)
    kw = d.kwargs
    m = kw["mounts"][0]
    assert m["Target"] == "/work/r" and m["VolumeOptions"]["Subpath"] == "r" and m["Source"] == "aerotunnel_workdata" and "volumes" not in kw
    assert kw["read_only"] is True and "/tmp" in kw["tmpfs"] and kw["environment"]["HOME"] == "/home/sandbox"
    assert kw["labels"] == {"aerotunnel.managed": "1", "aerotunnel.run_id": "r"} and kw["network_mode"] == "none"


def test_remove_orphans_keeps_active_runs_and_foreign_containers():
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    mine_active = _C(f"aerotunnel-{a}-simpleFoam", {"aerotunnel.managed": "1", "aerotunnel.run_id": a})
    mine_dead = _C(f"aerotunnel-{b}-snappyHexMesh", {"aerotunnel.managed": "1", "aerotunnel.run_id": b})
    legacy = _C(f"aerotunnel-{b}-blockMesh", {})  # no labels, recognised by the name
    foreign = _C("aerotunnel-metrics-sidecar", {})
    removed = DockerRunner(client=_Docker([mine_active, mine_dead, legacy, foreign])).remove_orphans({a})
    assert sorted(removed) == sorted([mine_dead.name, legacy.name])
    assert mine_dead.removed and legacy.removed and not mine_active.removed and not foreign.removed


def test_cleanup_workdirs_only_removes_old_inactive_run_dirs(tmp_path):
    import os
    from worker.tasks import cleanup_workdirs
    old_dead, old_active, fresh_dead = (str(uuid.uuid4()) for _ in range(3))
    for name in (old_dead, old_active, fresh_dead, "not-a-run"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "f").write_text("x")
    for name in (old_dead, old_active, "not-a-run"):
        os.utime(tmp_path / name, (1, 1))
    removed = cleanup_workdirs(str(tmp_path), {old_active}, min_age_s=3600)
    assert removed == [old_dead] and not (tmp_path / old_dead).exists()
    assert (tmp_path / old_active).exists() and (tmp_path / fresh_dead).exists() and (tmp_path / "not-a-run").exists()
