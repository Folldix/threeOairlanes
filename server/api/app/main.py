from __future__ import annotations

import logging
from contextlib import asynccontextmanager, closing
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware

from .config import settings
from .deps import get_bus, get_queue, get_repo, get_storage, get_user_id
from .events import EventBus
from .models import (
    ACTIVE_STATUSES, TERMINAL_STATUSES, ArtifactLinks, Case, CaseCreate, Geometry, GeometryCreate,
    GeometryFormat, GeometryRef, GeometryStatus, GeometryUpload, Project, ProjectCreate, Result, Run,
    RunCreate, RunEvent, RunStatus, SliceLinks, SolverBackendKind,
)
from .queue import RunQueue, inspect_task_ids
from .reaper import reap_orphans
from .repository import Repository
from .storage import Storage, geometry_key, geometry_staging_key, geometry_upload_key
from .stl import HashingReader, validate_stl_stream

log = logging.getLogger("aerotunnel.api")


def run_to_event(run: Run, result: Result | None = None) -> RunEvent:
    return RunEvent(
        run_id=run.id, status=run.status, stage=run.stage, progress=run.progress, step=run.step,
        cd=result.cd if result else None, cl=result.cl if result else None, error=run.error,
    )


def _with_run_links(run: Run, storage: Storage) -> Run:
    return run.model_copy(update={"log_url": storage.presign_get(run.log_key) if run.log_key else None})


def _links(res: Result, storage: Storage) -> Result:
    k = res.artifact_keys
    g = storage.presign_get

    def one(key: str | None) -> str | None:
        return g(key) if key else None

    links = ArtifactLinks(
        slices=[SliceLinks(field=s.field, axis=s.axis, header_url=g(s.header_key), data_url=g(s.data_key)) for s in k.slices],
        surface_cp_url=one(k.surface_cp), force_history_url=one(k.force_history),
        vtk_url=one(k.vtk_internal), vtk_surface_url=one(k.vtk_surface), log_url=one(k.log),
    )
    return res.model_copy(update={"artifacts": links})


def _celery_alive_check():
    """alive(run_id) for the startup reaper; None (liveness unknown) when Celery is disabled or does not answer."""
    if not settings.celery_enabled:
        return None
    from .queue import CeleryRunQueue

    q = get_queue()
    if not isinstance(q, CeleryRunQueue):
        return None
    cache: dict = {}

    def alive(run_id: str) -> bool | None:
        if "ids" not in cache:
            cache["ids"] = inspect_task_ids(q._app())
        ids = cache["ids"]
        return None if ids is None else run_id in ids

    return alive


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:  # best effort: bucket + 30-day lifecycle rule (verified by reading it back)
            st = get_storage()
            if hasattr(st, "ensure_bucket"):
                await run_in_threadpool(st.ensure_bucket)
        except Exception as exc:
            log.warning("Object storage not ready: %s", exc)
        try:  # free the "1 active run" slot of runs whose worker died while the API was down
            # Conservative: the SAME threshold (REAPER_STALE_MINUTES) and Celery liveness check as the periodic reaper.
            # A worker that is merely slow to heartbeat is never failed by an API restart; writes are conditional anyway.
            await run_in_threadpool(reap_orphans, get_repo(), get_bus(), alive=_celery_alive_check())
        except Exception as exc:
            log.warning("Startup reaper failed: %s", exc)
        yield

    app = FastAPI(title="AeroTunnel API", version="0.2.0", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_methods=["*"],
        allow_headers=["*"],  # includes X-User-Id
    )

    @app.get("/api/health", operation_id="getHealth", include_in_schema=False)
    def health() -> dict:
        return {"status": "ok"}

    # ------------------------------------------------------------ projects
    @app.get("/api/projects", response_model=list[Project], operation_id="listProjects", tags=["projects"])
    def list_projects(repo: Repository = Depends(get_repo)):
        return repo.list_projects()

    @app.post("/api/projects", response_model=Project, status_code=201, operation_id="createProject", tags=["projects"])
    def create_project(body: ProjectCreate, repo: Repository = Depends(get_repo)):
        return repo.add_project(Project(**body.model_dump()))

    @app.get("/api/projects/{project_id}", response_model=Project, operation_id="getProject", tags=["projects"])
    def get_project(project_id: UUID, repo: Repository = Depends(get_repo)):
        p = repo.get_project(project_id)
        if p is None:
            raise HTTPException(404, "Project not found")
        return p

    # ------------------------------------------------------------ geometries
    @app.post("/api/geometries", response_model=GeometryUpload, status_code=201, operation_id="createGeometry", tags=["geometries"],
              responses={413: {"description": "Declared size exceeds the limit"}})
    def create_geometry(body: GeometryCreate, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        if repo.get_project(body.project_id) is None:
            raise HTTPException(404, "Project not found")
        if body.format is not GeometryFormat.stl:
            raise HTTPException(422, "Only STL geometries are supported by the server pipeline")
        if body.size_bytes > settings.max_stl_bytes:
            raise HTTPException(413, f"File too large: limit is {settings.max_stl_bytes} bytes")
        geo = repo.add_geometry(Geometry(**body.model_dump()))
        url = storage.presign_put(geometry_upload_key(geo.id), content_type="model/stl")
        return GeometryUpload(geometry=geo, upload_url=url, upload_headers={"Content-Type": "model/stl"},
                              expires_in=settings.signed_url_ttl)

    @app.post("/api/geometries/{geometry_id}/complete", response_model=Geometry, operation_id="completeGeometryUpload", tags=["geometries"],
              responses={409: {"description": "Object not uploaded yet"}, 413: {"description": "Uploaded file too large"},
                         422: {"description": "STL failed validation (detail = StlValidation)"}})
    def complete_geometry(geometry_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        geo = repo.get_geometry(geometry_id)
        if geo is None:
            raise HTTPException(404, "Geometry not found")
        up = geometry_upload_key(geo.id)
        if geo.status is GeometryStatus.valid and geo.sha256:
            # Idempotent: the content is frozen. Whatever is PUT to the (still signed) upload URL later is never read.
            storage.delete(up)
            return geo.model_copy(update={"source_url": storage.presign_get(geometry_key(geo.id, geo.sha256))})
        size = storage.head_size(up)
        if size is None:
            raise HTTPException(409, "No file uploaded to the signed URL yet")
        if size > settings.max_stl_bytes:
            storage.delete(up)
            raise HTTPException(413, f"File too large: {size} > {settings.max_stl_bytes} bytes")
        # 1) Snapshot: server-side copy to a key nobody can PUT to, then drop the client-writable one. Everything below
        #    (validation, hash, final object) is derived from this snapshot, so it cannot change under us.
        staging = geometry_staging_key(geo.id)
        storage.copy(up, staging)
        storage.delete(up)
        snap_size = storage.head_size(staging) or 0
        # 2) Single streaming pass: validation (bounded memory, early stop) + SHA-256.
        try:
            with closing(storage.open_stream(staging)) as fp:
                reader = HashingReader(fp)
                report = validate_stl_stream(reader, snap_size, max_bytes=settings.max_stl_bytes, max_triangles=settings.max_stl_triangles)
                if report.ok:
                    reader.drain()
                    digest = reader.hexdigest()
        except Exception:
            storage.delete(staging)
            raise
        if not report.ok:
            storage.delete(staging)
            repo.save_geometry(geo.model_copy(update={"size_bytes": snap_size, "validation": report, "status": GeometryStatus.invalid, "sha256": None}))
            raise HTTPException(422, detail=report.model_dump(mode="json"))
        # 3) Immutable, content-addressed object.
        final = geometry_key(geo.id, digest)
        storage.copy(staging, final)
        storage.delete(staging)
        geo = geo.model_copy(update={"size_bytes": snap_size, "validation": report, "status": GeometryStatus.valid, "sha256": digest})
        repo.save_geometry(geo)
        return geo.model_copy(update={"source_url": storage.presign_get(final)})

    @app.get("/api/geometries/{geometry_id}", response_model=Geometry, operation_id="getGeometry", tags=["geometries"])
    def get_geometry(geometry_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        geo = repo.get_geometry(geometry_id)
        if geo is None:
            raise HTTPException(404, "Geometry not found")
        if geo.status is GeometryStatus.valid and geo.sha256:
            geo = geo.model_copy(update={"source_url": storage.presign_get(geometry_key(geo.id, geo.sha256))})
        return geo

    # ------------------------------------------------------------ cases
    @app.get("/api/projects/{project_id}/cases", response_model=list[Case], operation_id="listCases", tags=["cases"])
    def list_cases(project_id: UUID, repo: Repository = Depends(get_repo)):
        if repo.get_project(project_id) is None:
            raise HTTPException(404, "Project not found")
        return repo.list_cases(project_id)

    @app.post("/api/projects/{project_id}/cases", response_model=Case, status_code=201, operation_id="createCase", tags=["cases"])
    def create_case(project_id: UUID, body: CaseCreate, repo: Repository = Depends(get_repo)):
        if repo.get_project(project_id) is None:
            raise HTTPException(404, "Project not found")
        if isinstance(body.geometry, GeometryRef):
            geo = repo.get_geometry(body.geometry.geometry_id)
            if geo is None or geo.project_id != project_id:
                raise HTTPException(404, "Geometry not found in this project")
            if geo.status is not GeometryStatus.valid:
                raise HTTPException(422, f"Geometry is not valid (status: {geo.status.value})")
        return repo.add_case(Case(project_id=project_id, **body.model_dump()))

    @app.get("/api/cases/{case_id}", response_model=Case, operation_id="getCase", tags=["cases"])
    def get_case(case_id: UUID, repo: Repository = Depends(get_repo)):
        c = repo.get_case(case_id)
        if c is None:
            raise HTTPException(404, "Case not found")
        return c

    # ------------------------------------------------------------ runs
    @app.post("/api/cases/{case_id}/runs", response_model=Run, status_code=202, operation_id="createRun", tags=["runs"],
              responses={409: {"description": "User already has an active run"}, 503: {"description": "Queue unavailable"}})
    def create_run(case_id: UUID, body: RunCreate | None = None, user_id: str = Depends(get_user_id),
                   repo: Repository = Depends(get_repo), queue: RunQueue = Depends(get_queue)):
        c = repo.get_case(case_id)
        if c is None:
            raise HTTPException(404, "Case not found")
        backend = (body.backend if body else None) or c.solver.backend
        if backend is not SolverBackendKind.openfoam:
            raise HTTPException(422, "The server runs only the 'openfoam' backend; LBM runs execute on the client")
        sha: str | None = None
        if isinstance(c.geometry, GeometryRef):
            geo = repo.get_geometry(c.geometry.geometry_id)
            if geo is None or geo.status is not GeometryStatus.valid or not geo.sha256:
                raise HTTPException(422, "Geometry is missing or not validated")
            sha = geo.sha256  # the worker refuses to run if the stored object no longer matches this hash
        # Atomic in the repository (PostgreSQL advisory lock per user): no check-then-insert race across processes.
        run = repo.add_run_if_under_limit(Run(case_id=case_id, backend=backend, user_id=user_id, geometry_sha256=sha),
                                          settings.max_active_runs_per_user)
        if run is None:
            raise HTTPException(409, f"Active run limit reached ({settings.max_active_runs_per_user} per user)")
        if not queue.enqueue(str(run.id)):
            repo.transition_run(run.id, expected_from=[RunStatus.queued], status=RunStatus.failed, error="Task queue unavailable")
            raise HTTPException(503, "Task queue unavailable")
        return run

    @app.get("/api/runs/{run_id}", response_model=Run, operation_id="getRun", tags=["runs"])
    def get_run(run_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        r = repo.get_run(run_id)
        if r is None:
            raise HTTPException(404, "Run not found")
        return _with_run_links(r, storage)

    @app.delete("/api/runs/{run_id}", response_model=Run, status_code=202, operation_id="cancelRun", tags=["runs"],
                responses={403: {"description": "Run belongs to another user"}, 409: {"description": "Run already finished"}})
    def cancel_run(run_id: UUID, user_id: str = Depends(get_user_id), repo: Repository = Depends(get_repo),
                   queue: RunQueue = Depends(get_queue), bus: EventBus = Depends(get_bus), storage: Storage = Depends(get_storage)):
        r = repo.get_run(run_id)
        if r is None:
            raise HTTPException(404, "Run not found")
        if r.user_id != user_id:
            raise HTTPException(403, "Run belongs to another user")
        if r.status in TERMINAL_STATUSES:
            raise HTTPException(409, f"Run already {r.status.value}")
        # 1) cooperative flag: the worker polls it while a container runs and stops that container.
        bus.request_cancel(run_id)
        # 2) revoke: drops the task if it has not been picked up yet.
        queue.revoke(str(run_id))
        if r.status is RunStatus.queued:
            # Conditional: if a worker claimed the run in the meantime it is cancelled cooperatively via the flag set above.
            moved = repo.transition_run(run_id, expected_from=[RunStatus.queued], status=RunStatus.cancelled, error="Cancelled by user")
            r = moved or repo.get_run(run_id) or r
            if moved is not None:
                bus.publish(run_id, run_to_event(r).model_dump(mode="json"))
        return _with_run_links(r, storage)

    @app.get("/api/runs/{run_id}/result", response_model=Result, operation_id="getRunResult", tags=["runs"])
    def get_result(run_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        run = repo.get_run(run_id)
        if run is None:
            raise HTTPException(404, "Run not found")
        res = repo.get_result(run_id)
        if res is None or run.status is not RunStatus.done:  # a result written by a worker that lost the race is never exposed
            raise HTTPException(404, "Result not available yet")
        return _links(res, storage)

    # ------------------------------------------------------------ schema-only helper
    @app.get("/api/schemas/run-event", response_model=RunEvent, operation_id="getRunEventSchema", tags=["schemas"],
             summary="Sample of the WS /ws/runs/{id} message (exists so clients can generate the RunEvent type)")
    def run_event_schema() -> RunEvent:
        return RunEvent(run_id=UUID(int=0), status=RunStatus.queued, progress=0.0, step=0)

    # ------------------------------------------------------------ websocket
    @app.websocket("/ws/runs/{run_id}")
    async def ws_run(ws: WebSocket, run_id: UUID, repo: Repository = Depends(get_repo), bus: EventBus = Depends(get_bus)):
        await ws.accept()
        if await run_in_threadpool(repo.get_run, run_id) is None:
            await ws.close(code=4404, reason="Run not found")
            return

        def _snapshot() -> tuple[dict, bool]:
            run = repo.get_run(run_id)
            ev = run_to_event(run, repo.get_result(run_id)).model_dump(mode="json")
            return ev, run.status in TERMINAL_STATUSES

        async def snapshot() -> tuple[dict, bool]:  # sync DB calls must not block the event loop
            return await run_in_threadpool(_snapshot)

        try:
            stream = bus.subscribe(run_id, idle_timeout=5.0)  # subscribes on first iteration; the idle re-check closes the snapshot/subscribe gap
            ev, done = await snapshot()
            await ws.send_json(ev)
            last = ev
            if done:
                await ws.close()
                return
            async for msg in stream:
                if msg is None:  # idle: re-check DB in case an event was missed; send only if changed
                    ev, done = await snapshot()
                    if ev != last:
                        await ws.send_json(ev)
                        last = ev
                else:
                    await ws.send_json(msg)
                    done = msg.get("status") in {s.value for s in TERMINAL_STATUSES}
                if done:
                    break
            await ws.close()
        except WebSocketDisconnect:
            return

    return app


app = create_app()
