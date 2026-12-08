import numpy as np
import pytest

from app.storage import geometry_key, geometry_upload_key
from app.stl import validate_stl

from .conftest import CASE_BODY
from .helpers import ascii_stl, binary_stl, cube_stl


def _project(client):
    return client.post("/api/projects", json={"name": "P"}).json()


def _create(client, pid, size):
    r = client.post("/api/geometries", json={"project_id": pid, "name": "cube", "size_bytes": size})
    assert r.status_code == 201, r.text
    return r.json()


def test_presigned_upload_and_complete_valid_cube(client, env):
    p = _project(client)
    data = cube_stl()
    up = _create(client, p["id"], len(data))
    g = up["geometry"]
    assert up["upload_method"] == "PUT" and g["status"] == "pending_upload"
    assert f"geometries/{g['id']}/upload.stl" in up["upload_url"] and "X-Amz-Signature" in up["upload_url"]
    # not uploaded yet -> 409
    assert client.post(f"/api/geometries/{g['id']}/complete").status_code == 409
    env.storage.put_bytes(geometry_upload_key(g["id"]), data)  # simulates the browser PUT to the signed URL
    r = client.post(f"/api/geometries/{g['id']}/complete")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "valid" and body["validation"]["closed"] and body["validation"]["triangles"] == 12
    assert body["validation"]["encoding"] == "binary" and body["source_url"]
    assert client.get(f"/api/geometries/{g['id']}").json()["status"] == "valid"


def test_open_mesh_is_422_and_blocks_case(client, env):
    p = _project(client)
    data = cube_stl(drop_last=True)
    g = _create(client, p["id"], len(data))["geometry"]
    env.storage.put_bytes(geometry_upload_key(g["id"]), data)
    r = client.post(f"/api/geometries/{g['id']}/complete")
    assert r.status_code == 422
    det = r.json()["detail"]
    assert det["closed"] is False and det["open_edges"] > 0 and any("not closed" in e for e in det["errors"])
    assert client.get(f"/api/geometries/{g['id']}").json()["status"] == "invalid"
    case = dict(CASE_BODY, geometry={"kind": "mesh", "geometry_id": g["id"]})
    assert client.post(f"/api/projects/{p['id']}/cases", json=case).status_code == 422


def test_valid_geometry_usable_in_case(client, env):
    p = _project(client)
    data = cube_stl()
    g = _create(client, p["id"], len(data))["geometry"]
    env.storage.put_bytes(geometry_upload_key(g["id"]), data)
    client.post(f"/api/geometries/{g['id']}/complete")
    case = dict(CASE_BODY, geometry={"kind": "mesh", "geometry_id": g["id"], "scale": 0.1})
    assert client.post(f"/api/projects/{p['id']}/cases", json=case).status_code == 201


def test_declared_and_actual_size_limits(client, env, monkeypatch):
    from app import main
    monkeypatch.setattr(main.settings, "max_stl_bytes", 1000)
    p = _project(client)
    r = client.post("/api/geometries", json={"project_id": p["id"], "name": "big", "size_bytes": 5000})
    assert r.status_code == 413
    g = _create(client, p["id"], 500)["geometry"]
    env.storage.put_bytes(geometry_upload_key(g["id"]), b"x" * 5000)
    assert client.post(f"/api/geometries/{g['id']}/complete").status_code == 413


def test_non_stl_and_unknown_project_rejected(client):
    p = _project(client)
    assert client.post("/api/geometries", json={"project_id": p["id"], "name": "m", "size_bytes": 10, "format": "obj"}).status_code == 422
    import uuid
    assert client.post("/api/geometries", json={"project_id": str(uuid.uuid4()), "name": "m", "size_bytes": 10}).status_code == 404


# ---- pure STL validation
def test_validate_ascii_cube_ok():
    from .helpers import cube_stl
    from app.stl import parse_stl
    tris, _ = parse_stl(cube_stl())
    rep = validate_stl(ascii_stl(tris), max_bytes=10**6, max_triangles=100)
    assert rep.ok and rep.encoding == "ascii" and rep.vertices == 8 and rep.bounds == (-0.5,) * 3 + (0.5,) * 3


def test_validate_rejections():
    big = validate_stl(cube_stl(), max_bytes=100, max_triangles=100)
    assert not big.ok and "limit" in big.errors[0]
    many = validate_stl(cube_stl(), max_bytes=10**6, max_triangles=11)
    assert not many.ok and "triangles" in many.errors[0]
    junk = validate_stl(b"hello world" * 20, max_bytes=10**6, max_triangles=100)
    assert not junk.ok
    trunc = validate_stl(cube_stl()[:-10], max_bytes=10**6, max_triangles=100)
    assert not trunc.ok
    # a face present twice => edges shared by 3 triangles
    tris = np.frombuffer(cube_stl()[84:], dtype=np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")]))["v"]
    dup = validate_stl(binary_stl(np.concatenate([tris, tris[:1]])), max_bytes=10**6, max_triangles=100)
    assert not dup.ok and dup.non_manifold_edges > 0
    nan = tris.copy(); nan[0, 0, 0] = np.nan
    assert not validate_stl(binary_stl(nan), max_bytes=10**6, max_triangles=100).ok
