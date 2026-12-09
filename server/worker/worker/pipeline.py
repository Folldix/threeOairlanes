"""Run pipeline: queued -> meshing -> solving -> postprocessing -> done (or failed / cancelled).

Each step is a separate function taking a RunContext. Containers are started through the
ContainerRunner abstraction so tests can use a fake without Docker.

Work directory layout (shared Docker volume, mounted at cfg.work_dir in worker and containers):
  <work_dir>/<run_id>/            OpenFOAM case (system/, constant/, 0.orig/, 0/, postProcessing/, ...)
  <work_dir>/<run_id>/_pv/        pvpython script, config and raw outputs
  <work_dir>/<run_id>/run.log     full log of all stages (uploaded to MinIO even for failed/cancelled runs)
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np

from app.events import EventBus
from app.models import (
    ArtifactKeys, ForceSample, GeometryRef, GeometryStatus, Result, Run, RunEvent, RunStatus, SliceKeys, DomainMode,
    TERMINAL_STATUSES,
)
from app.repository import Repository
from app.storage import Storage, geometry_key, run_key
from app.stl import parse_stl, write_binary_stl

from . import foam_config
from .config import WorkerSettings, worker_settings
from .forces import parse_force_coeffs, to_csv
from .glb import write_glb_with_cp
from .residuals import SimpleFoamLogParser, finite_residuals
from .runner import ContainerResult, ContainerRunner, ContainerSpec

log = logging.getLogger("aerotunnel.pipeline")
PV_SCRIPT = Path(__file__).parent / "pv" / "postprocess.py"


class PipelineError(Exception):
    """User-visible failure of a pipeline step."""


class RunCancelled(Exception):
    pass


class RunLost(Exception):
    """A conditional DB update matched 0 rows: the reaper / cancel path already moved the run to a terminal state.
    The worker must stop at once (kill the container, write no result, never resurrect the run)."""


@dataclass
class Deps:
    repo: Repository
    storage: Storage
    bus: EventBus
    runner: ContainerRunner
    cfg: WorkerSettings = worker_settings
    event_interval: float = 0.5  # min seconds between published progress events (0 in tests)
    clock: Callable[[], float] = time.monotonic


@dataclass
class RunContext:
    deps: Deps
    run: Run
    case: object
    dir: Path  # local path of the case dir
    deadline: float
    geometry_id: object = None
    stl_bbox: tuple | None = None
    domain: foam_config.Domain | None = None
    body: foam_config.Body | None = None
    tail: deque = field(default_factory=lambda: deque(maxlen=20))
    last_residuals: dict | None = None
    _last_emit: float = -1e9
    _last_beat: float = -1e9
    _containers: list[str] = field(default_factory=list)
    _logf: object = None
    lost: threading.Event = field(default_factory=threading.Event)
    _pending: dict = field(default_factory=dict)

    # ---- logging
    def log(self, stage: str, line: str) -> None:
        line = line.rstrip("\r\n")
        if self._logf is None:
            self._logf = open(self.dir / "run.log", "a", encoding="utf-8", errors="replace")
        self._logf.write(f"[{stage}] {line}\n")
        self.tail.append(line[:200])

    def close_log(self) -> None:
        if self._logf is not None:
            self._logf.close()
            self._logf = None

    # ---- state
    @property
    def container_dir(self) -> str:
        return f"{self.deps.cfg.work_dir.rstrip('/')}/{self.run.id}"

    def should_cancel(self) -> bool:
        # `lost` (reaper/cancel already finalised the run) also makes the container watchdog kill the container.
        return self.lost.is_set() or self.deps.bus.is_cancel_requested(self.run.id)

    def check_cancel(self) -> None:
        if self.lost.is_set():
            raise RunLost()
        if self.deps.bus.is_cancel_requested(self.run.id):
            raise RunCancelled()

    def remaining(self) -> float:
        left = self.deadline - self.deps.clock()
        if left <= 0:
            raise PipelineError("Run exceeded the time limit")
        return left

    def update(self, *, status: RunStatus | None = None, stage: str | None = None, progress: float | None = None,
               step: int | None = None, residuals: dict | None = None, force: bool = False, emit: bool = True, **extra) -> None:
        upd: dict = {k: v for k, v in dict(status=status, stage=stage, progress=progress, step=step).items() if v is not None}
        upd.update(extra)
        upd["updated_at"] = Run.model_fields["updated_at"].default_factory()
        self.run = self.run.model_copy(update=upd)
        self._pending.update({k: v for k, v in upd.items() if k != "updated_at"})  # throttled changes are flushed with the next persisted one
        if residuals is not None:
            self.last_residuals = residuals
        now = self.deps.clock()
        if not force and now - self._last_emit < self.deps.event_interval:
            return
        self._last_emit = now
        changes, self._pending = self._pending, {}
        # Atomic conditional write (never over a terminal run); merged into the stored row, not written over a stale copy.
        persisted = self.deps.repo.transition_run(self.run.id, **changes)
        if persisted is None:
            self.lost.set()
            raise RunLost()
        if emit:
            self.publish()

    def heartbeat(self) -> None:
        """Persist `updated_at` at least every cfg.heartbeat_interval_s even when no progress event is due
        (silent meshing stages). The orphan reaper fails runs whose heartbeat stopped."""
        now = self.deps.clock()
        if now - self._last_beat >= self.deps.cfg.heartbeat_interval_s:
            self._last_beat = now
            try:
                self.update(force=True, emit=False)
            except RunLost:
                raise
            except Exception as exc:  # a DB blip must not kill the solver run
                log.warning("heartbeat failed: %s", exc)

    def publish(self, result: Result | None = None) -> None:
        ev = RunEvent(
            run_id=self.run.id, status=self.run.status, stage=self.run.stage, progress=self.run.progress, step=self.run.step,
            residuals=self.last_residuals, cd=result.cd if result else None, cl=result.cl if result else None,
            log_tail=list(self.tail), error=self.run.error,
        )
        try:
            self.deps.bus.publish(self.run.id, ev.model_dump(mode="json"))
        except Exception as exc:  # events are best effort; the DB is the source of truth
            log.warning("publish failed: %s", exc)


# ------------------------------------------------------------------ container helpers
def _foam_script(cfg: WorkerSettings, cmd: str) -> str:
    return f"set -o pipefail; source {cfg.foam_bashrc} && {cmd}"


def run_container(ctx: RunContext, *, stage: str, image: str, script: str, on_line: Callable[[str], None] | None = None) -> None:
    cfg = ctx.deps.cfg
    ctx.check_cancel()
    spec = ContainerSpec(
        name=f"aerotunnel-{ctx.run.id}-{stage}", run_id=str(ctx.run.id), image=image, script=script, workdir=ctx.container_dir,
        timeout_s=ctx.remaining(), cpus=cfg.container_cpus, memory=cfg.container_memory, user=cfg.container_user,
    )
    ctx._containers.append(spec.name)

    def handle(line: str) -> None:
        ctx.heartbeat()
        ctx.log(stage, line)
        if on_line:
            on_line(line)

    res: ContainerResult = ctx.deps.runner.run(spec, handle, ctx.should_cancel)
    if ctx.lost.is_set():
        raise RunLost()
    if res.cancelled:
        raise RunCancelled()
    if res.timed_out:
        raise PipelineError(f"{stage} timed out (run limit {cfg.run_timeout_s // 60} min)")
    if res.exit_code != 0:
        raise PipelineError(f"{stage} failed with exit code {res.exit_code}")


# ------------------------------------------------------------------ step 1: case files
def step_prepare(ctx: RunContext) -> foam_config.FoamCase:
    """Fetch/transform the STL and write the OpenFOAM case from templates."""
    case = ctx.case
    ctx.update(status=RunStatus.meshing, stage="prepare", progress=0.01, force=True)
    stl_bbox = None
    if isinstance(case.geometry, GeometryRef):
        geo = ctx.deps.repo.get_geometry(case.geometry.geometry_id)
        if geo is None or geo.status is not GeometryStatus.valid:
            raise PipelineError("Geometry is missing or not validated")
        expected = ctx.run.geometry_sha256
        if not expected or geo.sha256 != expected:
            raise PipelineError("Geometry hash is not bound to this run or the geometry changed since the run was queued")
        raw = ctx.deps.storage.get_bytes(geometry_key(geo.id, expected), max_bytes=ctx.deps.cfg.max_stl_bytes)
        actual = hashlib.sha256(raw).hexdigest()
        if actual != expected:  # the stored object is not what the API validated: refuse to feed it to the solver
            raise PipelineError(f"Geometry integrity check failed: SHA-256 {actual[:12]}... != expected {expected[:12]}...")
        ctx.log("prepare", f"geometry sha256 verified: {expected}")
        tris, _ = parse_stl(raw, max_triangles=ctx.deps.cfg.max_triangles)
        tris = tris.astype(np.float64) * case.geometry.scale
        lo, hi = tris.reshape(-1, 3).min(axis=0), tris.reshape(-1, 3).max(axis=0)
        center = (lo + hi) / 2
        tris = tris - center  # body centred at the origin; the tunnel is laid out around it
        stl_bbox = (tuple(float(v) for v in lo - center), tuple(float(v) for v in hi - center))
        tri_dir = ctx.dir / "constant" / "triSurface"
        tri_dir.mkdir(parents=True, exist_ok=True)
        (tri_dir / "model.stl").write_bytes(write_binary_stl(tris.astype(np.float32)))
        ctx.stl_bbox = stl_bbox
    try:
        fc = foam_config.render_case(case, stl_bbox=stl_bbox)
    except foam_config.CaseConfigError as exc:
        raise PipelineError(str(exc)) from exc
    for rel, text in fc.files.items():
        p = ctx.dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    (ctx.dir / "case.foam").write_text("", encoding="utf-8")
    ctx.domain, ctx.body = fc.domain, fc.body
    _chown_tree(ctx.dir, ctx.deps.cfg.container_user)
    ctx.log("prepare", f"case written: {len(fc.files)} files, body={fc.body.kind}")
    return fc


def _chown_tree(path: Path, user: str) -> None:
    if not hasattr(os, "chown"):
        return
    try:
        uid, gid = (int(x) for x in user.split(":"))
        for root, dirs, files in os.walk(path):
            for n in [root, *[os.path.join(root, x) for x in dirs + files]]:
                os.chown(n, uid, gid)
    except (ValueError, OSError):
        pass  # best effort (non-root test environments)


# ------------------------------------------------------------------ step 2: meshing
def step_mesh(ctx: RunContext) -> None:
    cfg = ctx.deps.cfg
    stages = [("blockMesh", "blockMesh", 0.02)]
    if ctx.body and ctx.body.kind == "mesh":
        stages.append(("surfaceFeatureExtract", "surfaceFeatureExtract", 0.05))
    stages.append(("snappyHexMesh", "snappyHexMesh -overwrite && rm -rf 0 && cp -r 0.orig 0", 0.07))
    for stage, cmd, prog in stages:
        ctx.update(status=RunStatus.meshing, stage=stage, progress=prog, force=True)
        run_container(ctx, stage=stage, image=cfg.foam_image, script=_foam_script(cfg, cmd))
    if not (ctx.dir / "constant" / "polyMesh").exists():
        raise PipelineError("Meshing produced no polyMesh")


# ------------------------------------------------------------------ step 3: solver
def step_solve(ctx: RunContext) -> SimpleFoamLogParser:
    cfg = ctx.deps.cfg
    end = ctx.case.solver.max_steps
    parser = SimpleFoamLogParser()
    ctx.update(status=RunStatus.solving, stage="simpleFoam", progress=0.12, step=0, force=True)

    def on_line(line: str) -> None:
        snap = parser.feed(line)
        if snap is not None:
            ctx.update(status=RunStatus.solving, stage="simpleFoam", step=snap.iteration,
                       progress=min(0.12 + 0.78 * snap.iteration / end, 0.9), residuals=finite_residuals(snap.residuals))

    run_container(ctx, stage="simpleFoam", image=cfg.foam_image, script=_foam_script(cfg, "simpleFoam"), on_line=on_line)
    final = parser.converged_at or parser.iteration
    ctx.update(status=RunStatus.solving, stage="simpleFoam", step=final, progress=0.9, force=True)
    return parser


# ------------------------------------------------------------------ step 4: postprocessing
def slice_specs(dom: foam_config.Domain, body: foam_config.Body, mode: DomainMode, max_res: int) -> list[dict]:
    def raster(lu: float, lv: float) -> tuple[int, int]:  # rows, cols
        cols = max_res if lu >= lv else max(8, round(max_res * lu / lv))
        rows = max_res if lv > lu else max(8, round(max_res * lv / lu))
        return rows, cols

    Lx, Ly, Lz = dom.xmax - dom.xmin, dom.ymax - dom.ymin, dom.zmax - dom.zmin
    specs = []
    rows, cols = raster(Lx, Ly)
    specs.append(dict(axis="z", position=0.0, plane_axes=["x", "y"], bounds=[dom.xmin, dom.xmax, dom.ymin, dom.ymax],
                      shape=[rows, cols], sampling_bounds=[dom.xmin, dom.xmax, dom.ymin, dom.ymax, 0.0, 0.0], sampling_dims=[cols, rows, 1]))
    if mode is DomainMode.d3:
        rows, cols = raster(Lx, Lz)
        specs.append(dict(axis="y", position=0.0, plane_axes=["x", "z"], bounds=[dom.xmin, dom.xmax, dom.zmin, dom.zmax],
                          shape=[rows, cols], sampling_bounds=[dom.xmin, dom.xmax, 0.0, 0.0, dom.zmin, dom.zmax], sampling_dims=[cols, 1, rows]))
        xc = body.center[0]
        rows, cols = raster(Ly, Lz)
        specs.append(dict(axis="x", position=xc, plane_axes=["y", "z"], bounds=[dom.ymin, dom.ymax, dom.zmin, dom.zmax],
                          shape=[rows, cols], sampling_bounds=[xc, xc, dom.ymin, dom.ymax, dom.zmin, dom.zmax], sampling_dims=[1, cols, rows]))
    return specs


def step_postprocess(ctx: RunContext) -> Path:
    """Runs pvpython in the ParaView container; returns the local output dir (<case>/_pv/out)."""
    cfg = ctx.deps.cfg
    ctx.update(status=RunStatus.postprocessing, stage="pvpython", progress=0.9, force=True)
    pv = ctx.dir / "_pv"
    (pv / "out").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(PV_SCRIPT, pv / "postprocess.py")
    assert ctx.domain is not None and ctx.body is not None
    pv_cfg = dict(
        case_dir=ctx.container_dir, out_dir=f"{ctx.container_dir}/_pv/out", mag_u=ctx.case.flow.inlet_velocity,
        slices=slice_specs(ctx.domain, ctx.body, ctx.case.domain.mode, cfg.slice_max_resolution),
    )
    (pv / "config.json").write_text(json.dumps(pv_cfg, indent=2), encoding="utf-8")
    _chown_tree(pv, cfg.container_user)
    run_container(ctx, stage="pvpython", image=cfg.paraview_image,
                  script=f"pvpython {ctx.container_dir}/_pv/postprocess.py {ctx.container_dir}/_pv/config.json")
    return pv / "out"


def verify_slice(header_path: Path, data_path: Path) -> dict:
    h = json.loads(header_path.read_text(encoding="utf-8"))
    for k in ("field", "units", "axis", "shape", "bounds", "dtype"):
        if k not in h:
            raise PipelineError(f"slice header {header_path.name} lacks '{k}'")
    rows, cols = h["shape"]
    expected = rows * cols * 4
    if h["dtype"] != "float32" or data_path.stat().st_size != expected or h.get("byte_length", expected) != expected:
        raise PipelineError(f"slice payload {data_path.name} does not match its header")
    return h


# ------------------------------------------------------------------ step 5: artifacts
def find_force_file(case_dir: Path) -> Path | None:
    base = case_dir / "postProcessing" / "forceCoeffs"
    if not base.exists():
        return None
    for name in ("coefficient.dat", "forceCoeffs.dat"):
        cands = sorted(base.glob(f"*/{name}"), key=lambda p: float(p.parent.name) if p.parent.name.replace('.', '', 1).isdigit() else 0.0)
        if cands:
            return cands[-1]
    return None


def step_upload(ctx: RunContext, out_dir: Path) -> Result:
    st, rid = ctx.deps.storage, ctx.run.id
    keys = ArtifactKeys()
    ctx.update(status=RunStatus.postprocessing, stage="upload", progress=0.95, force=True)

    # slices
    for hp in sorted((out_dir / "slices").glob("*.json")):
        dp = hp.with_suffix(".bin")
        h = verify_slice(hp, dp)
        hk, dk = run_key(rid, "slices", hp.name), run_key(rid, "slices", dp.name)
        st.put_bytes(hk, hp.read_bytes(), content_type="application/json")
        st.put_bytes(dk, dp.read_bytes())
        keys.slices.append(SliceKeys(field=h["field"], axis=h["axis"], header_key=hk, data_key=dk))
    if not keys.slices:
        raise PipelineError("pvpython produced no slices")

    # surface -> GLB with per-vertex _CP
    raw = out_dir / "surface" / "model_raw.npz"
    if not raw.exists():
        raise PipelineError("pvpython produced no surface")
    with np.load(raw) as z:
        glb = write_glb_with_cp(z["points"], z["tris"], z["cp"])
    keys.surface_cp = run_key(rid, "surface", "model_cp.glb")
    st.put_bytes(keys.surface_cp, glb, content_type="model/gltf-binary")

    # force history
    rows: list[dict] = []
    ff = find_force_file(ctx.dir)
    if ff is not None:
        rows = parse_force_coeffs(ff.read_text(encoding="utf-8", errors="replace"))
    if rows:
        keys.force_history = run_key(rid, "forces", "force_history.csv")
        st.put_bytes(keys.force_history, to_csv(rows).encode(), content_type="text/csv")
    else:
        ctx.log("upload", "WARNING: no forceCoeffs output found")

    # VTK
    for fname, attr in (("internal.vtu", "vtk_internal"), ("model.vtp", "vtk_surface")):
        p = out_dir / "vtk" / fname
        if p.exists():
            k = run_key(rid, "vtk", fname)
            st.put_bytes(k, p.read_bytes())
            setattr(keys, attr, k)

    last = rows[-1] if rows else None
    return Result(
        run_id=rid, cd=last["cd"] if last else None, cl=last["cl"] if last else None, step=int(last["step"]) if last else ctx.run.step,
        history_tail=[ForceSample(step=int(r["step"]), cd=r["cd"], cl=r["cl"]) for r in rows[-1000:]], artifact_keys=keys,
    )


# ------------------------------------------------------------------ orchestration
def upload_log(ctx: RunContext) -> str | None:
    ctx.close_log()
    p = ctx.dir / "run.log"
    if not p.exists():
        return None
    key = run_key(ctx.run.id, "logs", "run.log")
    try:
        ctx.deps.storage.put_bytes(key, p.read_bytes(), content_type="text/plain; charset=utf-8")
        return key
    except Exception as exc:
        log.warning("log upload failed: %s", exc)
        return None


def _heartbeat_loop(ctx: RunContext, stop: threading.Event) -> None:
    """Independent of container output: refresh `updated_at` every cfg.heartbeat_interval_s with a conditional UPDATE.
    0 rows (the reaper/cancel path finalised the run) sets ctx.lost, which makes the container watchdog kill the container."""
    interval = max(ctx.deps.cfg.heartbeat_interval_s, 0.05)
    while not stop.wait(interval):
        try:
            if ctx.deps.repo.transition_run(ctx.run.id) is None:
                ctx.lost.set()
                return
        except Exception as exc:  # a DB blip must not kill the solver run
            log.warning("heartbeat thread: %s", exc)


def execute_run(run_id, deps: Deps) -> Run | None:
    repo = deps.repo
    run = repo.get_run(run_id)
    if run is None or run.status is not RunStatus.queued:
        return run  # unknown, already cancelled by the API, or duplicate delivery
    # Claim: queued -> meshing atomically. Loses against a concurrent cancel/reaper/duplicate delivery; in that case
    # nothing was touched (no work dir, no container).
    claimed = repo.transition_run(run.id, expected_from=[RunStatus.queued], status=RunStatus.meshing, stage="prepare", progress=0.01)
    if claimed is None:
        return repo.get_run(run_id)
    run = claimed
    case = repo.get_case(run.case_id)
    work = Path(deps.cfg.work_dir) / str(run.id)
    work.mkdir(parents=True, exist_ok=True)
    ctx = RunContext(deps=deps, run=run, case=case, dir=work, deadline=deps.clock() + deps.cfg.run_timeout_s)
    stop_beat = threading.Event()
    beat = threading.Thread(target=_heartbeat_loop, args=(ctx, stop_beat), daemon=True, name=f"heartbeat-{run.id}")
    beat.start()
    final: dict
    result: Result | None = None
    lost = False
    try:
        if case is None:
            raise PipelineError("Case not found")
        ctx.check_cancel()
        step_prepare(ctx)
        step_mesh(ctx)
        step_solve(ctx)
        out = step_postprocess(ctx)
        result = step_upload(ctx, out)
        final = dict(status=RunStatus.done, stage="done", progress=1.0, error=None)
    except RunLost:
        lost = True
        _stop_containers(ctx)
        ctx.log("pipeline", "run was finalised elsewhere (reaper/cancel); worker stopped")
        final = {}
    except RunCancelled:
        _stop_containers(ctx)
        ctx.log("pipeline", "cancelled by user")
        final = dict(status=RunStatus.cancelled, error="Cancelled by user")
    except PipelineError as exc:
        _stop_containers(ctx)
        ctx.log("pipeline", f"FAILED: {exc}")
        final = dict(status=RunStatus.failed, error=str(exc))
    except Exception as exc:  # incl. celery SoftTimeLimitExceeded
        _stop_containers(ctx)
        log.exception("run %s crashed", run.id)
        ctx.log("pipeline", f"FAILED: {type(exc).__name__}: {exc}")
        final = dict(status=RunStatus.failed, error=f"{type(exc).__name__}: {exc}"[:500])
    stop_beat.set()
    beat.join(timeout=5)
    lost = lost or ctx.lost.is_set()
    log_key = upload_log(ctx)
    if lost:
        # Never write the result or change the status. Only attach the log to the already-final run (best effort).
        if log_key:
            try:
                repo.transition_run(run.id, expected_from=TERMINAL_STATUSES, log_key=log_key)
            except Exception as exc:
                log.warning("could not attach log to finalised run: %s", exc)
        shutil.rmtree(work, ignore_errors=True)
        return repo.get_run(run.id)
    if result is not None and log_key:
        result.artifact_keys.log = log_key
    if result is not None:
        repo.save_result(result)  # not exposed by the API until the run is `done`
    try:
        ctx.update(log_key=log_key, force=True, emit=False, **final)  # persist, then publish exactly once (with Cd/Cl)
    except RunLost:  # finalised by the reaper/cancel between the last step and now: keep their verdict
        shutil.rmtree(work, ignore_errors=True)
        return repo.get_run(run.id)
    ctx.publish(result)
    shutil.rmtree(work, ignore_errors=True)
    return ctx.run


def _stop_containers(ctx: RunContext) -> None:
    if ctx._containers:
        try:
            ctx.deps.runner.stop(ctx._containers[-1])
        except Exception:
            pass
