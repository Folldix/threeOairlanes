import uuid

import pytest

from .conftest import CASE_BODY


def _project(client):
    r = client.post("/api/projects", json={"name": "P1"})
    assert r.status_code == 201
    return r.json()


def _case(client, pid):
    r = client.post(f"/api/projects/{pid}/cases", json=CASE_BODY)
    assert r.status_code == 201, r.text
    return r.json()


def test_project_flow(client):
    p = _project(client)
    assert client.get(f"/api/projects/{p['id']}").json()["name"] == "P1"
    assert len(client.get("/api/projects").json()) == 1
    assert client.get(f"/api/projects/{uuid.uuid4()}").status_code == 404


def test_case_flow_and_defaults(client):
    p = _project(client)
    c = _case(client, p["id"])
    assert c["solver"]["backend"] == "openfoam" and c["solver"]["mesh_refinement_level"] == 3
    assert c["flow"]["kinematic_viscosity"] > 0
    assert client.get(f"/api/cases/{c['id']}").json()["id"] == c["id"]
    assert len(client.get(f"/api/projects/{p['id']}/cases").json()) == 1


@pytest.mark.parametrize("mutate", [
    lambda b: b["flow"].update(inlet_velocity=-1),
    lambda b: b["geometry"].update(diameter=0),
    lambda b: b["domain"].update(nz=8),  # 2D requires nz == 1
    lambda b: b["reference"].update(area=-2),
    lambda b: b["solver"].update(force_read_interval=0) if "solver" in b else b.update(solver={"force_read_interval": 0}),
])
def test_case_validation(client, mutate):
    import copy
    p = _project(client)
    body = copy.deepcopy(CASE_BODY)
    mutate(body)
    assert client.post(f"/api/projects/{p['id']}/cases", json=body).status_code == 422


def test_run_queued_and_enqueued(client, env):
    c = _case(client, _project(client)["id"])
    r = client.post(f"/api/cases/{c['id']}/runs")
    assert r.status_code == 202
    run = r.json()
    assert run["status"] == "queued" and run["backend"] == "openfoam" and run["user_id"] == "anonymous"
    assert env.queue.enqueued == [run["id"]]
    assert client.get(f"/api/runs/{run['id']}").json()["status"] == "queued"
    assert client.get(f"/api/runs/{run['id']}/result").status_code == 404


def test_run_rejects_client_side_backend(client):
    c = _case(client, _project(client)["id"])
    assert client.post(f"/api/cases/{c['id']}/runs", json={"backend": "lbm_wasm"}).status_code == 422


def test_ws_snapshot_then_scripted_events(client, env):
    c = _case(client, _project(client)["id"])
    run = client.post(f"/api/cases/{c['id']}/runs").json()
    env.bus.scripted = [
        {"type": "run_event", "run_id": run["id"], "status": "solving", "stage": "simpleFoam", "progress": 0.5, "step": 150,
         "residuals": {"Ux": 1e-3, "p": 2e-2}, "cd": None, "cl": None, "log_tail": ["Time = 150"], "error": None},
        {"type": "run_event", "run_id": run["id"], "status": "done", "stage": "done", "progress": 1.0, "step": 300,
         "residuals": None, "cd": 1.2, "cl": 0.01, "log_tail": [], "error": None},
    ]
    with client.websocket_connect(f"/ws/runs/{run['id']}") as ws:
        first, second, third = ws.receive_json(), ws.receive_json(), ws.receive_json()
    assert first["status"] == "queued" and first["residuals"] is None and first["log_tail"] == []
    assert second["status"] == "solving" and second["residuals"]["p"] == 2e-2
    assert third["status"] == "done" and third["cd"] == 1.2
    assert set(first) == {"type", "run_id", "status", "stage", "progress", "step", "residuals", "cd", "cl", "log_tail", "error"}


def test_ws_unknown_run_closes(client):
    with client.websocket_connect(f"/ws/runs/{uuid.uuid4()}") as ws:
        with pytest.raises(Exception):
            ws.receive_json()


def test_cors_defaults(client):
    for origin in ("http://localhost:5173", "tauri://localhost", "http://tauri.localhost"):
        r = client.options("/api/projects", headers={"Origin": origin, "Access-Control-Request-Method": "POST",
                                                      "Access-Control-Request-Headers": "x-user-id,content-type"})
        assert r.headers.get("access-control-allow-origin") == origin
    r = client.options("/api/projects", headers={"Origin": "http://evil.example", "Access-Control-Request-Method": "GET"})
    assert "access-control-allow-origin" not in r.headers


def test_openapi_exposes_run_event_and_statuses(client):
    spec = client.get("/openapi.json").json()
    schemas = spec["components"]["schemas"]
    assert "RunEvent" in schemas and {"residuals", "stage", "log_tail"} <= set(schemas["RunEvent"]["properties"])
    assert schemas["RunStatus"]["enum"] == ["queued", "meshing", "solving", "postprocessing", "done", "failed", "cancelled"]
    ids = {op["operationId"] for p in spec["paths"].values() for op in p.values()}
    assert {"createGeometry", "completeGeometryUpload", "getGeometry", "cancelRun", "getRunEventSchema"} <= ids
