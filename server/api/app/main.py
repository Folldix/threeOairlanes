from __future__ import annotations

import asyncio
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, WebSocket, WebSocketDisconnect

from .models import (
    Case, CaseCreate, Project, ProjectCreate, Result, Run, RunCreate, RunEvent,
)
from .queue import enqueue_run
from .repository import InMemoryRepository, Repository

_repo = InMemoryRepository()


def get_repo() -> Repository:
    return _repo


def _event(run: Run, result: Result | None) -> dict:
    return RunEvent(
        run_id=run.id,
        status=run.status,
        progress=run.progress,
        step=run.step,
        cd=result.cd if result else None,
        cl=result.cl if result else None,
    ).model_dump(mode="json")


def create_app() -> FastAPI:
    app = FastAPI(title="AeroTunnel API", version="0.1.0")

    @app.get("/api/health", operation_id="getHealth", include_in_schema=False)
    def health() -> dict:
        return {"status": "ok"}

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

    @app.get("/api/projects/{project_id}/cases", response_model=list[Case], operation_id="listCases", tags=["cases"])
    def list_cases(project_id: UUID, repo: Repository = Depends(get_repo)):
        if repo.get_project(project_id) is None:
            raise HTTPException(404, "Project not found")
        return repo.list_cases(project_id)

    @app.post("/api/projects/{project_id}/cases", response_model=Case, status_code=201, operation_id="createCase", tags=["cases"])
    def create_case(project_id: UUID, body: CaseCreate, repo: Repository = Depends(get_repo)):
        if repo.get_project(project_id) is None:
            raise HTTPException(404, "Project not found")
        return repo.add_case(Case(project_id=project_id, **body.model_dump()))

    @app.get("/api/cases/{case_id}", response_model=Case, operation_id="getCase", tags=["cases"])
    def get_case(case_id: UUID, repo: Repository = Depends(get_repo)):
        c = repo.get_case(case_id)
        if c is None:
            raise HTTPException(404, "Case not found")
        return c

    @app.post("/api/cases/{case_id}/runs", response_model=Run, status_code=202, operation_id="createRun", tags=["runs"])
    def create_run(case_id: UUID, body: RunCreate | None = None, repo: Repository = Depends(get_repo)):
        c = repo.get_case(case_id)
        if c is None:
            raise HTTPException(404, "Case not found")
        backend = (body.backend if body else None) or c.solver.backend
        run = repo.add_run(Run(case_id=case_id, backend=backend))
        # Best effort; failure keeps the run in 'queued'.
        enqueue_run(str(run.id))
        return run

    @app.get("/api/runs/{run_id}", response_model=Run, operation_id="getRun", tags=["runs"])
    def get_run(run_id: UUID, repo: Repository = Depends(get_repo)):
        r = repo.get_run(run_id)
        if r is None:
            raise HTTPException(404, "Run not found")
        return r

    @app.get("/api/runs/{run_id}/result", response_model=Result, operation_id="getRunResult", tags=["runs"])
    def get_result(run_id: UUID, repo: Repository = Depends(get_repo)):
        if repo.get_run(run_id) is None:
            raise HTTPException(404, "Run not found")
        res = repo.get_result(run_id)
        if res is None:
            raise HTTPException(404, "Result not available yet")
        return res

    @app.websocket("/ws/runs/{run_id}")
    async def ws_run(ws: WebSocket, run_id: UUID):
        repo = get_repo()
        await ws.accept()
        if repo.get_run(run_id) is None:
            await ws.close(code=4404, reason="Run not found")
            return
        last: dict | None = None
        try:
            while True:
                run = repo.get_run(run_id)
                if run is None:
                    break
                ev = _event(run, repo.get_result(run_id))
                if ev != last:
                    await ws.send_json(ev)
                    last = ev
                if run.status.value in ("completed", "failed", "cancelled"):
                    break
                try:  # wait for a client message or poll timeout
                    await asyncio.wait_for(ws.receive_text(), timeout=1.0)
                except asyncio.TimeoutError:
                    pass
            await ws.close()
        except WebSocketDisconnect:
            return

    return app


app = create_app()
