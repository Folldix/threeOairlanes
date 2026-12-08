import os

os.environ["CELERY_ENABLED"] = "false"

import pytest
from fastapi.testclient import TestClient

from app.deps import get_bus, get_queue, get_repo, get_storage
from app.events import InMemoryEventBus
from app.main import app
from app.repository import InMemoryRepository
from app.storage import MemoryStorage

from .helpers import FakeQueue


class Env:
    def __init__(self):
        self.repo = InMemoryRepository()
        self.storage = MemoryStorage()
        self.bus = InMemoryEventBus()
        self.queue = FakeQueue()


@pytest.fixture()
def env():
    e = Env()
    app.dependency_overrides[get_repo] = lambda: e.repo
    app.dependency_overrides[get_storage] = lambda: e.storage
    app.dependency_overrides[get_bus] = lambda: e.bus
    app.dependency_overrides[get_queue] = lambda: e.queue
    yield e
    app.dependency_overrides.clear()


@pytest.fixture()
def client(env):
    return TestClient(app)


CASE_BODY = {
    "name": "cylinder-2d",
    "geometry": {"kind": "cylinder", "diameter": 0.1},
    "domain": {"mode": "2d", "size_x": 2.0, "size_y": 1.0, "size_z": 0.1, "nx": 400, "ny": 200, "nz": 1},
    "flow": {"inlet_velocity": 10.0},
    "reference": {"length": 0.1, "area": 0.01},
    "solver": {"backend": "openfoam", "max_steps": 300, "force_read_interval": 10},
}
