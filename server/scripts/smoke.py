#!/usr/bin/env python3
"""End-to-end smoke test against a running stack (docker compose up -d). Stdlib only.

  python server/scripts/smoke.py [--base http://localhost:8080] [--kind cylinder|cube] [--steps 60] [--alpha 0] [--beta 0]

Exercises: project -> (STL upload via presigned PUT through the proxy + complete/SHA-256) -> case -> run ->
WebSocket-less polling of queued->meshing->solving->postprocessing->done -> result + artifact downloads.
Exit code 0 only if the run is `done`, Cd/Cl are finite and every artifact URL downloads.
"""
import argparse
import json
import math
import struct
import sys
import time
import urllib.error
import urllib.request


def call(method, url, body=None, headers=None, raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    h = {"Content-Type": "application/json"} if raw is None and body is not None else {}
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            payload = r.read()
            return r.status, payload
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def j(method, url, body=None, headers=None):
    code, payload = call(method, url, body, headers)
    try:
        return code, json.loads(payload)
    except ValueError:
        return code, payload


def cube_stl(size):
    return box_stl(size, size, size)


def box_stl(dx, dy, dz):
    v = [(x, y, z) for x in (-dx / 2, dx / 2) for y in (-dy / 2, dy / 2) for z in (-dz / 2, dz / 2)]
    quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    tris = []
    for a, b, c, d in quads:
        tris += [(a, b, c), (a, c, d)]
    out = b"smoke".ljust(80, b"\0") + struct.pack("<I", len(tris))
    for t in tris:
        out += struct.pack("<3f", 0, 0, 0) + b"".join(struct.pack("<3f", *v[i]) for i in t) + b"\0\0"
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://localhost:8080")
    ap.add_argument("--kind", choices=["cylinder", "cube"], default="cylinder")
    ap.add_argument("--box", default="0.2,0.2,0.2", help="cube kind: dx,dy,dz of the closed box STL in metres (y is up)")
    ap.add_argument("--steps", type=int, default=60)
    ap.add_argument("--alpha", type=float, default=0.0)
    ap.add_argument("--beta", type=float, default=0.0)
    ap.add_argument("--timeout", type=int, default=1500)
    a = ap.parse_args()
    api = a.base.rstrip("/") + "/api"
    user = {"X-User-Id": f"smoke-{int(time.time())}"}

    code, p = j("POST", f"{api}/projects", {"name": "smoke"})
    assert code == 201, (code, p)
    if a.kind == "cylinder":
        geometry = {"kind": "cylinder", "diameter": 0.1}
        domain = {"mode": "2d", "size_x": 2.0, "size_y": 1.0, "size_z": 0.1, "nx": 40, "ny": 20, "nz": 1}
        ref = {"length": 0.1, "area": 0.01}
    else:
        bx = [float(x) for x in a.box.split(",")]
        stl = box_stl(*bx)
        code, up = j("POST", f"{api}/geometries", {"project_id": p["id"], "name": "cube", "size_bytes": len(stl)})
        assert code == 201, (code, up)
        code, _ = call("PUT", up["upload_url"], headers=up["upload_headers"], raw=stl)
        assert code in (200, 204), f"presigned PUT through proxy failed: {code} {_[:200]}"
        code, geo = j("POST", f"{api}/geometries/{up['geometry']['id']}/complete")
        assert code == 200, (code, geo)
        print("geometry sha256:", geo["sha256"], "closed:", geo["validation"]["closed"])
        geometry = {"kind": "mesh", "geometry_id": geo["id"]}
        domain = {"mode": "3d", "size_x": 3.0, "size_y": 1.5, "size_z": 1.5, "nx": 30, "ny": 15, "nz": 15}
        ref = {"length": bx[0], "area": bx[0] * bx[2]}
    case = {"name": "smoke", "geometry": geometry, "domain": domain,
            "flow": {"inlet_velocity": 10.0, "angle_of_attack_deg": a.alpha, "sideslip_deg": a.beta},
            "reference": ref, "solver": {"backend": "openfoam", "max_steps": a.steps, "force_read_interval": 5, "mesh_refinement_level": 2}}
    code, c = j("POST", f"{api}/projects/{p['id']}/cases", case)
    assert code == 201, (code, c)
    code, run = j("POST", f"{api}/cases/{c['id']}/runs", None, user)
    assert code == 202, (code, run)
    print("run", run["id"], "bound geometry sha:", run.get("geometry_sha256"))
    code, again = j("POST", f"{api}/cases/{c['id']}/runs", None, user)
    print("second run while active ->", code, "(expected 409)")
    assert code == 409

    seen, t0 = [], time.time()
    while time.time() - t0 < a.timeout:
        code, r = j("GET", f"{api}/runs/{run['id']}")
        tag = (r["status"], r.get("stage"))
        if tag != (seen[-1] if seen else None):
            seen.append(tag)
            print(f"[{int(time.time() - t0):4d}s] {r['status']:<15} stage={r.get('stage')} step={r['step']} progress={r['progress']:.2f}")
        if r["status"] in ("done", "failed", "cancelled"):
            break
        time.sleep(3)
    if r["status"] != "done":
        print("RUN DID NOT FINISH:", r["status"], r.get("error"))
        if r.get("log_url"):
            print(call("GET", r["log_url"])[1].decode(errors="replace")[-4000:])
        return 1
    code, res = j("GET", f"{api}/runs/{run['id']}/result")
    assert code == 200, (code, res)
    print(f"Cd={res['cd']} Cl={res['cl']} step={res['step']} history={len(res['history_tail'])}")
    ok = res["cd"] is not None and math.isfinite(res["cd"]) and math.isfinite(res["cl"])
    art = res["artifacts"]
    urls = {"surface_cp": art["surface_cp_url"], "force_history": art["force_history_url"], "vtk": art["vtk_url"],
            "vtk_surface": art["vtk_surface_url"], "log": art["log_url"]}
    for i, s in enumerate(art["slices"]):
        urls[f"slice{i}_header"], urls[f"slice{i}_data"] = s["header_url"], s["data_url"]
    for name, u in urls.items():
        code, body = call("GET", u) if u else (0, b"")
        print(f"  artifact {name:<18} {code} {len(body)} bytes")
        ok &= code == 200 and len(body) > 0
    print("force history head:", call("GET", urls["force_history"])[1].decode().splitlines()[:3])
    print("SMOKE", "OK" if ok else "FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
