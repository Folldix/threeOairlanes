import uuid

from app.models import RunStatus

from .conftest import CASE_BODY


def _case(client):
    p = client.post("/api/projects", json={"name": "P"}).json()
    return client.post(f"/api/projects/{p['id']}/cases", json=CASE_BODY).json()


def test_one_active_run_per_user(client, env):
    c = _case(client)
    h1, h2 = {"X-User-Id": "alice"}, {"X-User-Id": "bob"}
    r1 = client.post(f"/api/cases/{c['id']}/runs", headers=h1)
    assert r1.status_code == 202
    assert client.post(f"/api/cases/{c['id']}/runs", headers=h1).status_code == 409
    assert client.post(f"/api/cases/{c['id']}/runs", headers=h2).status_code == 202  # other user is independent
    # once the first run finishes the user can queue again
    run = env.repo.get_run(uuid.UUID(r1.json()["id"]))
    env.repo.save_run(run.model_copy(update={"status": RunStatus.done}))
    assert client.post(f"/api/cases/{c['id']}/runs", headers=h1).status_code == 202


def test_failed_enqueue_is_503_and_does_not_block_user(client, env):
    c = _case(client)
    env.queue.ok = False
    assert client.post(f"/api/cases/{c['id']}/runs").status_code == 503
    env.queue.ok = True
    assert client.post(f"/api/cases/{c['id']}/runs").status_code == 202


def test_cancel_queued_run(client, env):
    c = _case(client)
    run = client.post(f"/api/cases/{c['id']}/runs").json()
    r = client.delete(f"/api/runs/{run['id']}")
    assert r.status_code == 202 and r.json()["status"] == "cancelled"
    assert env.queue.revoked == [run["id"]] and run["id"] in env.bus.cancelled
    assert env.bus.published[-1][1]["status"] == "cancelled"
    assert client.delete(f"/api/runs/{run['id']}").status_code == 409  # already finished


def test_cancel_running_run_sets_flag_for_worker(client, env):
    c = _case(client)
    run = client.post(f"/api/cases/{c['id']}/runs").json()
    stored = env.repo.get_run(uuid.UUID(run["id"]))
    env.repo.save_run(stored.model_copy(update={"status": RunStatus.solving}))
    r = client.delete(f"/api/runs/{run['id']}")
    assert r.status_code == 202 and r.json()["status"] == "solving"  # the worker performs the final transition
    assert run["id"] in env.bus.cancelled


def test_cancel_other_users_run_forbidden(client):
    c = _case(client)
    run = client.post(f"/api/cases/{c['id']}/runs", headers={"X-User-Id": "alice"}).json()
    assert client.delete(f"/api/runs/{run['id']}", headers={"X-User-Id": "bob"}).status_code == 403
    assert client.delete(f"/api/runs/{uuid.uuid4()}").status_code == 404


def test_result_links_are_signed(client, env):
    from app.models import ArtifactKeys, Result, RunStatus, SliceKeys
    c = _case(client)
    run = client.post(f"/api/cases/{c['id']}/runs").json()
    keys = ArtifactKeys(slices=[SliceKeys(field="Umag", axis="z", header_key="runs/x/slices/Umag_z.json", data_key="runs/x/slices/Umag_z.bin")],
                        surface_cp="runs/x/surface/model_cp.glb", log="runs/x/logs/run.log")
    env.repo.save_result(Result(run_id=uuid.UUID(run["id"]), cd=1.1, cl=0.0, artifact_keys=keys))
    assert client.get(f"/api/runs/{run['id']}/result").status_code == 404  # not exposed until the run is done
    env.repo.transition_run(uuid.UUID(run["id"]), status=RunStatus.done)
    res = client.get(f"/api/runs/{run['id']}/result").json()
    assert "Umag_z.bin" in res["artifacts"]["slices"][0]["data_url"] and "X-Amz-Signature=get" in res["artifacts"]["slices"][0]["data_url"]
    assert "X-Amz-Signature=get" in res["artifacts"]["surface_cp_url"] and res["artifacts"]["vtk_url"] is None
