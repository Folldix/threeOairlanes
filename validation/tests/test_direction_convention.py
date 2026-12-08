"""Узгодженість конвенції кутів/напрямів між локальним LBM (Rust) і генератором кейсу OpenFOAM (воркер).

Джерело істини для знаку Cl: `d = (cosα cosβ, sinα, -cosα sinβ)`, `l = norm(ŷ - (ŷ·d)d)`, `s = d × l`
(`crates/geometry/src/transform.rs`). Еталонні вектори зберігає `fixtures/flow_directions.json`;
його генерує бінарник (`validation-runner directions --out ...`), а Rust-тест
`validation/runner` (`fixture_matches_rust_transform`) гарантує, що фікстура = формули Rust.
Тут — друга половина ланцюга: воркер (`foam_config.flow_directions`) дає ті самі d, l, s.
Тест без Docker і GPU, виконується завжди.
"""
import json
import math
import subprocess
from pathlib import Path

import pytest

from worker import foam_config

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).parent / "fixtures" / "flow_directions.json"
TOL = 2e-6  # фікстура зберігає f32 (Rust)


def _load(path=FIXTURE):
    return json.loads(path.read_text(encoding="utf-8"))["angles"]


def _dot(a, b):
    return sum(x * y for x, y in zip(a, b))


ANGLES = _load()


@pytest.mark.parametrize("item", ANGLES, ids=lambda i: f"a{i['alpha']:g}_b{i['beta']:g}")
def test_worker_directions_equal_rust_reference(item):
    d, l, s = foam_config.flow_directions(item["alpha"], item["beta"])
    assert d == pytest.approx(item["d"], abs=TOL)
    assert l == pytest.approx(item["l"], abs=TOL)
    assert s == pytest.approx(item["s"], abs=TOL)


@pytest.mark.parametrize("item", ANGLES, ids=lambda i: f"a{i['alpha']:g}_b{i['beta']:g}")
def test_reference_frame_is_right_handed_orthonormal(item):
    d, l, s = item["d"], item["l"], item["s"]
    for v in (d, l, s):
        assert math.sqrt(_dot(v, v)) == pytest.approx(1.0, abs=1e-5)
    assert abs(_dot(d, l)) < 1e-5 and abs(_dot(d, s)) < 1e-5 and abs(_dot(l, s)) < 1e-5
    # d × l = s (правостороння трійка) — однакова для LBM і для (інвертованого в forces.py) OpenFOAM
    cross = (d[1] * l[2] - d[2] * l[1], d[2] * l[0] - d[0] * l[2], d[0] * l[1] - d[1] * l[0])
    assert cross == pytest.approx(s, abs=1e-5)


@pytest.mark.parametrize("alpha", [2.0, 8.0, 20.0])
def test_positive_alpha_gives_positive_lift_for_a_body_force_up(alpha):
    """Сила на тіло в +y (пластина, потік знизу) проєктується на l як Cl > 0 — і в Rust, і в OpenFOAM."""
    by_angle = {(i["alpha"], i["beta"]): i for i in ANGLES}
    for sign in (+1, -1):
        item = by_angle.get((sign * 8.0, 0.0))
        if item is None:
            continue
        f_up = (0.0, 1.0, 0.0)
        cl_rust = _dot(f_up, item["l"])
        _, l_foam, _ = foam_config.flow_directions(item["alpha"], item["beta"])
        cl_foam = _dot(f_up, l_foam)
        assert cl_rust > 0 and cl_foam > 0  # l завжди з +y: знак Cl задає силова проєкція на l
        assert cl_foam == pytest.approx(cl_rust, abs=TOL)
    # потік із +y-компонентою при α > 0 (набігає знизу) в обох реалізаціях
    d, _, _ = foam_config.flow_directions(alpha, 0.0)
    assert d[1] > 0


def _runner_binary():
    for rel in ("target/release/validation-runner.exe", "target/release/validation-runner",
                "target/debug/validation-runner.exe", "target/debug/validation-runner"):
        p = ROOT / rel
        if p.is_file():
            return p
    return None


def test_live_rust_binary_matches_worker(tmp_path):
    """Якщо зібрано `validation-runner` — звіряємо з воркером «живі» значення Rust (не лише фікстуру)."""
    exe = _runner_binary()
    if exe is None:
        pytest.skip("validation-runner не зібрано (cargo build -p aerotunnel-validation-runner)")
    out = subprocess.run([str(exe), "directions", "8,0", "-8,0", "12,-7"], capture_output=True, text=True, timeout=60, check=True)
    items = json.loads(out.stdout)["angles"]
    assert len(items) == 3
    for it in items:
        d, l, s = foam_config.flow_directions(it["alpha"], it["beta"])
        assert d == pytest.approx(it["d"], abs=TOL) and l == pytest.approx(it["l"], abs=TOL) and s == pytest.approx(it["s"], abs=TOL)


def test_fixture_covers_required_angles():
    got = {(i["alpha"], i["beta"]) for i in ANGLES}
    assert {(0.0, 0.0), (8.0, 0.0), (-8.0, 0.0), (0.0, 10.0), (8.0, 5.0)} <= got
