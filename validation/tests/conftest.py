"""Спільна конфігурація validation/tests: шляхи до server/api (app.*) і server/worker (worker.*)."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
for p in (ROOT / "server" / "api", ROOT / "server" / "worker"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))


def pytest_configure(config):
    config.addinivalue_line("markers", "docker: потребує запущеного Docker Desktop та образів OpenFOAM (опційно)")
    config.addinivalue_line("markers", "gpu: потребує GPU (Rust-раннер валідації)")
