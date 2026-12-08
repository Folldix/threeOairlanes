from __future__ import annotations

import logging
import threading
from contextlib import asynccontextmanager
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from .config import settings
from .deps import get_bus, get_queue, get_repo, get_storage, get_user_id
from .events import EventBus
from .models import (
    ACTIVE_STATUSES, TERMINAL_STATUSES, ArtifactLinks, Case, CaseCreate, Geometry, GeometryCreate,
    GeometryFormat, GeometryRef, GeometryStatus, GeometryUpload, Project, ProjectCreate, Result, Run,
    RunCreate, RunEvent, RunStatus, SliceLinks, SolverBackendKind,
)
from .queue import RunQueue
from .repository import Repository
from .storage import Storage, geometry_key
from .stl import validate_stl

log = logging.getLogger("aerotunnel.api")
_run_lock = threading.Lock()  # serialises the "1 active run per user" check + insert within a process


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


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:  # best effort: bucket + 30-day lifecycle rule
            st = get_storage()
            if hasattr(st, "ensure_bucket"):
                st.ensure_bucket()
        except Exception as exc:
            log.warning("Object storage not ready: %s", exc)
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
        url = storage.presign_put(geometry_key(geo.id), content_type="model/stl")
        return GeometryUpload(geometry=geo, upload_url=url, upload_headers={"Content-Type": "model/stl"},
                              expires_in=settings.signed_url_ttl)

    @app.post("/api/geometries/{geometry_id}/complete", response_model=Geometry, operation_id="completeGeometryUpload", tags=["geometries"],
              responses={409: {"description": "Object not uploaded yet"}, 413: {"description": "Uploaded file too large"},
                         422: {"description": "STL failed validation (detail = StlValidation)"}})
    def complete_geometry(geometry_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        geo = repo.get_geometry(geometry_id)
        if geo is None:
            raise HTTPException(404, "Geometry not found")
        key = geometry_key(geo.id)
        size = storage.head_size(key)
        if size is None:
            raise HTTPException(409, "No file uploaded to the signed URL yet")
        if size > settings.max_stl_bytes:
            storage.delete(key)
            raise HTTPException(413, f"File too large: {size} > {settings.max_stl_bytes} bytes")
        data = storage.get_bytes(key, max_bytes=settings.max_stl_bytes)
        report = validate_stl(data, max_bytes=settings.max_stl_bytes, max_triangles=settings.max_stl_triangles)
        geo = geo.model_copy(update={
            "size_bytes": len(data), "validation": report,
            "status": GeometryStatus.valid if report.ok else GeometryStatus.invalid,
        })
        repo.save_geometry(geo)
        if not report.ok:
            raise HTTPException(422, detail=report.model_dump(mode="json"))
        return geo.model_copy(update={"source_url": storage.presign_get(key)})

    @app.get("/api/geometries/{geometry_id}", response_model=Geometry, operation_id="getGeometry", tags=["geometries"])
    def get_geometry(geometry_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        geo = repo.get_geometry(geometry_id)
        if geo is None:
            raise HTTPException(404, "Geometry not found")
        if geo.status is GeometryStatus.valid:
            geo = geo.model_copy(update={"source_url": storage.presign_get(geometry_key(geo.id))})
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
        with _run_lock:
            if repo.count_active_runs(user_id) >= settings.max_active_runs_per_user:
                raise HTTPException(409, f"Active run limit reached ({settings.max_active_runs_per_user} per user)")
            run = repo.add_run(Run(case_id=case_id, backend=backend, user_id=user_id))
        if not queue.enqueue(str(run.id)):
            run = repo.save_run(run.model_copy(update={"status": RunStatus.failed, "error": "Task queue unavailable"}))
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
            r = repo.save_run(r.model_copy(update={"status": RunStatus.cancelled, "error": "Cancelled by user"}))
            bus.publish(run_id, run_to_event(r).model_dump(mode="json"))
        return _with_run_links(r, storage)

    @app.get("/api/runs/{run_id}/result", response_model=Result, operation_id="getRunResult", tags=["runs"])
    def get_result(run_id: UUID, repo: Repository = Depends(get_repo), storage: Storage = Depends(get_storage)):
        if repo.get_run(run_id) is None:
            raise HTTPException(404, "Run not found")
        res = repo.get_result(run_id)
        if res is None:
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
        if repo.get_run(run_id) is None:
            await ws.close(code=4404, reason="Run not found")
            return

        def snapshot() -> tuple[dict, bool]:
            run = repo.get_run(run_id)
            ev = run_to_event(run, repo.get_result(run_id)).model_dump(mode="json")
            return ev, run.status in TERMINAL_STATUSES

        try:
            stream = bus.subscribe(run_id, idle_timeout=5.0)  # subscribes on first iteration; the idle re-check closes the snapshot/subscribe gap
            ev, done = snapshot()
            await ws.send_json(ev)
            last = ev
            if done:
                await ws.close()
                return
            async for msg in stream:
                if msg is None:  # idle: re-check DB in case an event was missed; send only if changed
                    ev, done = snapshot()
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
