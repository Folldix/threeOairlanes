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
    assert c["solver"]["backend"] == "lbm_wasm"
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


def test_run_stays_queued_without_broker(client):
    c = _case(client, _project(client)["id"])
    r = client.post(f"/api/cases/{c['id']}/runs")
    assert r.status_code == 202
    run = r.json()
    assert run["status"] == "queued" and run["backend"] == "lbm_wasm"
    assert client.get(f"/api/runs/{run['id']}").json()["status"] == "queued"
    assert client.get(f"/api/runs/{run['id']}/result").status_code == 404


def test_ws_run_event(client):
    c = _case(client, _project(client)["id"])
    run = client.post(f"/api/cases/{c['id']}/runs", json={"backend": "openfoam"}).json()
    with client.websocket_connect(f"/ws/runs/{run['id']}") as ws:
        ev = ws.receive_json()
    assert ev["type"] == "run_event"
    assert ev["status"] == "queued" and ev["step"] == 0
    assert set(ev) == {"type", "run_id", "status", "progress", "step", "cd", "cl"}
