import os

os.environ["CELERY_ENABLED"] = "false"

import pytest
from fastapi.testclient import TestClient

from app.main import app, get_repo
from app.repository import InMemoryRepository
import app.main as main_mod


@pytest.fixture()
def client():
    main_mod._repo = InMemoryRepository()
    return TestClient(app)


CASE_BODY = {
    "name": "cylinder-2d",
    "geometry": {"kind": "cylinder", "diameter": 0.1},
    "domain": {"mode": "2d", "size_x": 2.0, "size_y": 1.0, "size_z": 0.1, "nx": 400, "ny": 200, "nz": 1},
    "flow": {"inlet_velocity": 10.0},
    "reference": {"length": 0.1, "area": 0.01},
}
