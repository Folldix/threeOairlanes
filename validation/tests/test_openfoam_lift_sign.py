"""Опційний інтеграційний тест (маркер `docker`): знак Cl у реальному пайплайні OpenFOAM (simpleFoam у Docker).

Потрібен запущений стек (`docker compose -f server/docker-compose.yml up -d`, API на :8080). Без нього тест
пропускається. Тонка пластина (0.4 × 0.02 × 0.4 м) під α = +8° і −8°: Cl із `force_history.csv`
воркера має мати знак α (так само, як у локальному LBM — див. `lift_sign_follows_alpha_for_both_alpha_modes`
у `validation/runner`). Кількість ітерацій мала: перевіряється знак, а не збіжність.
"""
import csv
import io
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server" / "scripts"))
import smoke  # noqa: E402  (stdlib-only helper: j/call/box_stl)

pytestmark = pytest.mark.docker

BASE = os.environ.get("AEROTUNNEL_BASE", "http://localhost:8080").rstrip("/")
API = BASE + "/api"
BOX = (0.4, 0.02, 0.4)  # хорда x, товщина y, розмах z (м)


def _stack_up() -> bool:
    try:
        with urllib.request.urlopen(API + "/health", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def _run_plate(alpha: float, steps: int = 200, timeout: int = 1200) -> list[dict]:
    user = {"X-User-Id": f"pytest-sign-{int(time.time())}"}
    code, p = smoke.j("POST", f"{API}/projects", {"name": "sign"})
    assert code == 201, (code, p)
    stl = smoke.box_stl(*BOX)
    code, up = smoke.j("POST", f"{API}/geometries", {"project_id": p["id"], "name": "plate", "size_bytes": len(stl)})
    assert code == 201, (code, up)
    code, _ = smoke.call("PUT", up["upload_url"], headers=up["upload_headers"], raw=stl)
    assert code in (200, 204)
    code, geo = smoke.j("POST", f"{API}/geometries/{up['geometry']['id']}/complete")
    assert code == 200, (code, geo)
    case = {"name": f"plate{alpha:+g}", "geometry": {"kind": "mesh", "geometry_id": geo["id"]},
            "domain": {"mode": "3d", "size_x": 3.0, "size_y": 1.5, "size_z": 1.5, "nx": 30, "ny": 15, "nz": 15},
            "flow": {"inlet_velocity": 10.0, "angle_of_attack_deg": alpha, "sideslip_deg": 0.0},
            "reference": {"length": BOX[0], "area": BOX[0] * BOX[2]},
            "solver": {"backend": "openfoam", "max_steps": steps, "force_read_interval": 5, "mesh_refinement_level": 2}}
    code, c = smoke.j("POST", f"{API}/projects/{p['id']}/cases", case)
    assert code == 201, (code, c)
    code, run = smoke.j("POST", f"{API}/cases/{c['id']}/runs", None, user)
    assert code == 202, (code, run)
    t0 = time.time()
    while time.time() - t0 < timeout:
        code, r = smoke.j("GET", f"{API}/runs/{run['id']}")
        if r["status"] in ("done", "failed", "cancelled"):
            break
        time.sleep(3)
    assert r["status"] == "done", (r["status"], r.get("error"))
    code, res = smoke.j("GET", f"{API}/runs/{run['id']}/result")
    assert code == 200
    code, body = smoke.call("GET", res["artifacts"]["force_history_url"])
    assert code == 200
    return list(csv.DictReader(io.StringIO(body.decode())))


def _tail_cl(rows: list[dict], frac: float = 0.3) -> float:
    tail = rows[-max(1, int(len(rows) * frac)):]
    return sum(float(r["cl"]) for r in tail) / len(tail)


@pytest.mark.skipif(not _stack_up(), reason="стек OpenFOAM/Docker не запущений (docker compose -f server/docker-compose.yml up -d)")
@pytest.mark.parametrize("alpha", [8.0, -8.0])
def test_openfoam_plate_cl_sign_follows_alpha(alpha):
    rows = _run_plate(alpha)
    assert rows and rows[0].keys() >= {"step", "cd", "cl", "cs"}
    cl = _tail_cl(rows)
    print(json.dumps({"alpha": alpha, "cl_tail_mean": cl, "samples": len(rows)}))
    assert cl * alpha > 0, f"α = {alpha:+g}°: Cl(OpenFOAM) = {cl:+.4f} — знак не збігається з α (LBM дає той самий знак)"
    assert abs(cl) > 0.01
