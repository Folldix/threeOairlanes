"""Stage 4 / step 3 (validator): end-to-end races through the public API, a real heartbeat thread and a fake runner.

Complements test_stage4_races.py (unit-level conditional transitions) with two scenarios:
  (a) reaper <-> worker race during a "silent" container stage (no output, only the heartbeat thread keeps the run alive);
  (b) a run stuck in `queued` (lost broker message) -> reaper with a substituted clock -> `failed` -> slot freed.
Runs on memory + sqlite, and on PostgreSQL when TEST_POSTGRES_URL is set (same parametrisation as test_stage4_races).
"""
import os
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.deps import get_bus, get_queue, get_repo, get_storage
from app.events import InMemoryEventBus
from app.main import app
from app.models import RunStatus
from app.reaper import QUEUED_LOST_MSG, reap_orphans, reap_stuck_queued
from app.repository import InMemoryRepository
from app.sql_repository import SqlRepository
from app.storage import MemoryStorage
from worker import pipeline
from worker.config import WorkerSettings
from worker.runner import ContainerResult

from .conftest import CASE_BODY
from .fakes import FakeRunner
from .helpers import FakeQueue

PG_URL = os.getenv("TEST_POSTGRES_URL")


@pytest.fixture(params=["memory", "sqlite", "postgres"] if PG_URL else ["memory", "sqlite"])
def repo(request, tmp_path):
    if request.param == "memory":
        yield InMemoryRepository()
        return
    if request.param == "sqlite":
        # A FILE database, not ":memory:": the in-memory variant uses StaticPool, i.e. ONE shared DBAPI connection, and an
        # unlocked read in another thread (Session.close() -> rollback) can roll back a concurrent transition's UPDATE
        # before its commit. That is a test-environment artefact (production = PostgreSQL, a connection per session),
        # but it would make a threaded end-to-end race test flaky. A file DB gives every thread its own connection.
        yield SqlRepository(f"sqlite+pysqlite:///{tmp_path / 'race.db'}")
        return
    # PostgreSQL is shared between tests: start from empty tables and release the pool afterwards.
    from app.sql_repository import Base

    r = SqlRepository(PG_URL)
    Base.metadata.drop_all(r.engine)
    Base.metadata.create_all(r.engine)
    yield r
    r.engine.dispose()


class RecordingBus(InMemoryEventBus):
    def __init__(self):
        super().__init__()
        self.events: list[dict] = []

    def publish(self, run_id, event):
        self.events.append(event)
        super().publish(run_id, event)


@pytest.fixture()
def stack(repo):
    """API wired to the parametrised repo (same repo object the worker uses, like the shared DB in production)."""

    class S:
        pass

    s = S()
    s.repo, s.storage, s.bus, s.queue = repo, MemoryStorage(), RecordingBus(), FakeQueue()
    app.dependency_overrides[get_repo] = lambda: s.repo
    app.dependency_overrides[get_storage] = lambda: s.storage
    app.dependency_overrides[get_bus] = lambda: s.bus
    app.dependency_overrides[get_queue] = lambda: s.queue
    s.client = TestClient(app)
    pid = s.client.post("/api/projects", json={"name": "P"}).json()["id"]
    s.case_id = s.client.post(f"/api/projects/{pid}/cases", json=CASE_BODY).json()["id"]
    yield s
    app.dependency_overrides.clear()


def _create(s):
    return s.client.post(f"/api/cases/{s.case_id}/runs")


class _SilentRunner(FakeRunner):
    """`simpleFoam` produces no output at all (a long silent solver stage) and runs until the pipeline asks it to stop."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self.entered = threading.Event()

    def run(self, spec, on_line, should_cancel):
        if not spec.name.endswith("simpleFoam"):
            return super().run(spec, on_line, should_cancel)
        self.calls.append(spec)
        self.entered.set()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if should_cancel():  # the pipeline's container watchdog: `lost` or cancel flag
                return ContainerResult(137, cancelled=True)
            time.sleep(0.01)
        return ContainerResult(0)  # never reached in a correct pipeline


def _deps(s, tmp_path, runner):
    cfg = WorkerSettings()
    cfg.work_dir = str(tmp_path)
    cfg.heartbeat_interval_s = 0.05
    return pipeline.Deps(repo=s.repo, storage=s.storage, bus=s.bus, runner=runner, cfg=cfg, event_interval=0)


# ------------------------------------------------------------------ (a) reaper <-> worker, end to end
def test_reaper_races_live_worker_in_silent_stage(stack, tmp_path):
    s = stack
    run = _create(s)
    assert run.status_code == 202
    rid = uuid.UUID(run.json()["id"])
    assert _create(s).status_code == 409  # the single active slot is taken

    runner = _SilentRunner(bus=s.bus)
    deps = _deps(s, tmp_path, runner)
    out: dict = {}
    worker = threading.Thread(target=lambda: out.setdefault("run", pipeline.execute_run(rid, deps)), name="worker")
    worker.start()
    try:
        assert runner.entered.wait(15), "worker never reached the silent stage"

        # Phase 1: the container is silent, only the heartbeat THREAD keeps the run alive. A concurrent reaper with the
        # real clock and a 1 s threshold must never touch it, although the stage emits no output for 1.5 s.
        first = s.repo.get_run(rid).updated_at
        reaped_live: list = []
        stop = threading.Event()

        def live_reaper():
            while not stop.is_set():
                reaped_live.extend(reap_orphans(s.repo, s.bus, stale_after=timedelta(seconds=1.0)))
                time.sleep(0.02)

        rt = threading.Thread(target=live_reaper)
        rt.start()
        time.sleep(1.5)
        stop.set()
        rt.join(5)
        mid = s.repo.get_run(rid)
        assert reaped_live == [] and mid.status is RunStatus.solving and mid.updated_at > first
        assert worker.is_alive()

        # Phase 2: the clock jumps 1 h ahead (heartbeat looks dead). Two reapers race each other and the heartbeat thread.
        future = datetime.now(timezone.utc) + timedelta(hours=1)
        verdicts: list = []
        barrier = threading.Barrier(2)

        def reap():
            barrier.wait(5)
            verdicts.extend(reap_orphans(s.repo, s.bus, stale_after=timedelta(minutes=10), now=future))

        ts = [threading.Thread(target=reap) for _ in range(2)]
        [t.start() for t in ts]
        [t.join(10) for t in ts]
        assert len(verdicts) == 1, "exactly one reaper must win the conditional update"
    finally:
        worker.join(30)
    assert not worker.is_alive(), "worker must stop (RunLost) after the reaper finalised the run"

    final = s.repo.get_run(rid)
    assert final.status is RunStatus.failed and final.error.startswith("Run orphaned")
    assert final.error == verdicts[0].error  # the DB holds the reaper's verdict, not something the worker wrote afterwards
    assert s.repo.get_result(rid) is None
    assert s.client.get(f"/api/runs/{rid}/result").status_code == 404
    assert runner.stopped, "the container must be stopped"
    assert not any(c.name.endswith("pvpython") for c in runner.calls), "no stage after the lost one"
    terminal = [e for e in s.bus.events if e["status"] in ("done", "failed", "cancelled")]
    assert len(terminal) == 1 and terminal[0]["status"] == "failed", "exactly one terminal event was published"
    assert final.log_key is not None and not (tmp_path / str(rid)).exists()  # log attached, work dir removed
    assert s.repo.count_active_runs("anonymous") == 0
    assert _create(s).status_code == 202  # slot freed, a new run can be created


def test_live_heartbeat_keeps_run_through_reaper_until_done(stack, tmp_path):
    """Counter-case: no reaper verdict -> the same silent stage ends normally and the run reaches `done` with a result."""
    s = stack
    rid = uuid.UUID(_create(s).json()["id"])

    class Short(_SilentRunner):
        def run(self, spec, on_line, should_cancel):
            if spec.name.endswith("simpleFoam"):
                self.entered.set()
                time.sleep(0.5)  # silent for 10 heartbeat intervals
                return FakeRunner.run(self, spec, on_line, should_cancel)
            return super().run(spec, on_line, should_cancel)

    runner = Short(bus=s.bus)
    deps = _deps(s, tmp_path, runner)
    out: dict = {}
    t = threading.Thread(target=lambda: out.setdefault("run", pipeline.execute_run(rid, deps)))
    t.start()
    assert runner.entered.wait(15)
    assert reap_orphans(s.repo, s.bus, stale_after=timedelta(seconds=1.0)) == []
    t.join(30)
    assert out["run"].status is RunStatus.done and s.repo.get_run(rid).status is RunStatus.done
    assert s.repo.get_result(rid) is not None and s.client.get(f"/api/runs/{rid}/result").status_code == 200


# ------------------------------------------------------------------ (b) stuck queued -> reaper -> failed -> re-create
@pytest.mark.parametrize("queue_kind", ["lost_message", "null_queue"])
def test_stuck_queued_run_is_reaped_and_slot_is_freed(stack, queue_kind):
    from app.queue import NullRunQueue

    s = stack
    if queue_kind == "null_queue":
        s.queue = NullRunQueue()  # CELERY_ENABLED=false: enqueue "succeeds", nothing ever consumes it
    created = _create(s)
    assert created.status_code == 202 and created.json()["status"] == "queued"  # for lost_message FakeQueue accepted the id and dropped it
    rid = uuid.UUID(created.json()["id"])
    assert _create(s).status_code == 409

    # young run: no verdict, regardless of what the broker reports
    assert reap_stuck_queued(s.repo, s.bus, queued_task_ids=lambda: set()) == []
    assert s.repo.get_run(rid).status is RunStatus.queued

    later = datetime.now(timezone.utc) + timedelta(minutes=31)  # default SLA is 30 min

    # the broker still holds the task / cannot be asked: the run is NOT declared lost under the normal SLA
    assert reap_stuck_queued(s.repo, s.bus, queued_task_ids=lambda: {str(rid)}, now=later) == []
    assert reap_stuck_queued(s.repo, s.bus, queued_task_ids=lambda: None, now=later) == []
    assert s.repo.get_run(rid).status is RunStatus.queued and _create(s).status_code == 409

    # broker knows nothing about the run -> failed with the user-facing message
    out = reap_stuck_queued(s.repo, s.bus, queued_task_ids=lambda: set(), now=later)
    assert [r.id for r in out] == [rid]
    body = s.client.get(f"/api/runs/{rid}").json()
    assert body["status"] == "failed" and body["error"] == QUEUED_LOST_MSG
    assert "Задачу втрачено чергою" in body["error"]
    assert [e["status"] for e in s.bus.events if e["run_id"] == str(rid)] == ["failed"]
    assert s.repo.count_active_runs("anonymous") == 0

    # idempotent: a second pass does nothing; the user can start a new run
    assert reap_stuck_queued(s.repo, s.bus, queued_task_ids=lambda: set(), now=later) == []
    again = _create(s)
    assert again.status_code == 202 and again.json()["id"] != str(rid)


def test_late_message_for_reaped_queued_run_is_ignored(stack, tmp_path):
    """The lost message finally arrives after the reaper failed the run: the worker must not resurrect it."""
    s = stack
    rid = uuid.UUID(_create(s).json()["id"])
    reap_stuck_queued(s.repo, s.bus, queued_task_ids=lambda: set(), now=datetime.now(timezone.utc) + timedelta(minutes=31))
    runner = FakeRunner(bus=s.bus)
    out = pipeline.execute_run(rid, _deps(s, tmp_path, runner))
    assert out.status is RunStatus.failed and out.error == QUEUED_LOST_MSG
    assert runner.calls == [] and s.repo.get_result(rid) is None and not (tmp_path / str(rid)).exists()


def test_enqueue_failure_frees_slot_and_retry_succeeds(stack):
    s = stack
    s.queue = FakeQueue(ok=False)
    r = _create(s)
    assert r.status_code == 503
    failed = [x for x in s.repo.list_runs_by_status([RunStatus.failed])]
    assert len(failed) == 1 and failed[0].error == "Task queue unavailable"
    s.queue = FakeQueue(ok=True)
    assert _create(s).status_code == 202
