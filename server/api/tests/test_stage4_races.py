"""Stage 4 / step 1: atomic conditional run transitions, reaper <-> worker races, queued SLA."""
import os
import threading
import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.events import InMemoryEventBus
from app.models import Run, RunStatus, SolverBackendKind
from app.reaper import QUEUED_LOST_MSG, reap_orphans, reap_stuck_queued
from app.repository import InMemoryRepository
from app.sql_repository import SqlRepository
from worker import pipeline

from .fakes import FakeRunner
from .test_stage3 import _pipeline

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
PG_URL = os.getenv("TEST_POSTGRES_URL")  # e.g. postgresql+psycopg://user:pw@localhost:5433/db ; skipped when unset


@pytest.fixture(params=["memory", "sqlite"] + (["postgres"] if PG_URL else []))
def repo(request):
    if request.param == "memory":
        yield InMemoryRepository()
        return
    if request.param == "sqlite":
        yield SqlRepository("sqlite+pysqlite:///:memory:")
        return
    # PostgreSQL is shared between tests: start from empty tables and release the pool afterwards.
    from app.sql_repository import Base

    r = SqlRepository(PG_URL)
    Base.metadata.drop_all(r.engine)
    Base.metadata.create_all(r.engine)
    yield r
    r.engine.dispose()


def _run(repo, status=RunStatus.solving, age_min=0.0, created_min=None, user="u"):
    ts = NOW - timedelta(minutes=age_min)
    r = Run(case_id=uuid.uuid4(), backend=SolverBackendKind.openfoam, user_id=user, status=status, updated_at=ts,
            created_at=NOW - timedelta(minutes=age_min if created_min is None else created_min))
    return repo.add_run(r)


# ------------------------------------------------------------------ transition_run
def test_transition_merges_and_guards(repo):
    r = _run(repo, RunStatus.queued)
    assert repo.transition_run(r.id, expected_from=[RunStatus.meshing], status=RunStatus.solving) is None  # wrong expected
    got = repo.transition_run(r.id, expected_from=[RunStatus.queued], status=RunStatus.meshing, stage="blockMesh")
    assert got.status is RunStatus.meshing and repo.get_run(r.id).stage == "blockMesh"
    # merge, not overwrite: a changes-less heartbeat keeps status/stage and only refreshes updated_at
    before = repo.get_run(r.id).updated_at
    beat = repo.transition_run(r.id)
    assert beat.status is RunStatus.meshing and beat.stage == "blockMesh" and beat.updated_at >= before > NOW
    assert repo.transition_run(uuid.uuid4(), status=RunStatus.done) is None  # unknown run


def test_transition_never_resurrects_terminal(repo):
    for term in (RunStatus.failed, RunStatus.cancelled, RunStatus.done):
        r = _run(repo, term)
        assert repo.transition_run(r.id, status=RunStatus.solving, progress=0.5) is None
        assert repo.transition_run(r.id) is None  # not even a heartbeat
        assert repo.get_run(r.id).status is term and repo.get_run(r.id).progress == 0.0
    # explicit opt-in for terminal rows (attaching a log key) is allowed and keeps the status
    r = _run(repo, RunStatus.failed)
    got = repo.transition_run(r.id, expected_from=[RunStatus.failed], log_key="k")
    assert got.status is RunStatus.failed and repo.get_run(r.id).log_key == "k"


def test_transition_stale_before_guard(repo):
    r = _run(repo, RunStatus.solving, age_min=30)
    assert repo.transition_run(r.id, stale_before=NOW - timedelta(minutes=60), status=RunStatus.failed) is None
    assert repo.transition_run(r.id, stale_before=NOW - timedelta(minutes=10), status=RunStatus.failed).status is RunStatus.failed


def test_transition_is_atomic_under_concurrency(repo):
    r = _run(repo, RunStatus.queued)
    wins = []

    def claim():
        wins.append(repo.transition_run(r.id, expected_from=[RunStatus.queued], status=RunStatus.meshing) is not None)

    ts = [threading.Thread(target=claim) for _ in range(10)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert wins.count(True) == 1


# ------------------------------------------------------------------ reaper vs worker
def test_reaper_does_not_overwrite_done_cancelled_or_fresh_heartbeat(repo):
    stale = _run(repo, RunStatus.solving, 30)
    # a candidate list is read first; then the worker finishes / heartbeats before the reaper writes
    listed = repo.list_runs_by_status([RunStatus.solving])
    assert [x.id for x in listed] == [stale.id]
    real = repo.list_runs_by_status
    repo.list_runs_by_status = lambda st: [stale] if set(st) == {RunStatus.meshing, RunStatus.solving, RunStatus.postprocessing} else real(st)

    repo.transition_run(stale.id, status=RunStatus.done)  # worker finished after the reaper read the row
    assert reap_orphans(repo, stale_after=timedelta(minutes=10), now=NOW) == []
    assert repo.get_run(stale.id).status is RunStatus.done

    c = _run(repo, RunStatus.meshing, 30)
    repo.list_runs_by_status = lambda st: [c]
    repo.transition_run(c.id, status=RunStatus.cancelled)
    assert reap_orphans(repo, stale_after=timedelta(minutes=10), now=NOW) == []
    assert repo.get_run(c.id).status is RunStatus.cancelled

    # fresh heartbeat after the read: updated_at is now "real now" which is later than the cut-off NOW-10min
    h = _run(repo, RunStatus.solving, 30)
    repo.list_runs_by_status = lambda st: [h]
    repo.transition_run(h.id)  # heartbeat
    assert reap_orphans(repo, stale_after=timedelta(minutes=10), now=datetime.now(timezone.utc)) == []
    assert repo.get_run(h.id).status is RunStatus.solving


def test_reaper_still_fails_genuinely_stale_run(repo):
    stale = _run(repo, RunStatus.solving, 30)
    out = reap_orphans(repo, InMemoryEventBus(), stale_after=timedelta(minutes=10), now=NOW)
    assert [r.id for r in out] == [stale.id] and repo.get_run(stale.id).status is RunStatus.failed


# ------------------------------------------------------------------ worker stops on 0 rows
class _KillOnStage(FakeRunner):
    """Simulates the reaper failing the run while the container is running."""

    def __init__(self, repo, run_id, stage, **kw):
        super().__init__(**kw)
        self._repo, self._rid, self._stage = repo, run_id, stage

    def run(self, spec, on_line, should_cancel):
        if spec.name.endswith(self._stage):
            self._repo.transition_run(self._rid, status=RunStatus.failed, error="Run orphaned: reaped")
        return super().run(spec, on_line, should_cancel)


def test_worker_stops_when_run_was_finalised_by_reaper(tmp_path):
    deps, run, _ = _pipeline(tmp_path)
    runner = _KillOnStage(deps.repo, run.id, "snappyHexMesh", bus=deps.bus)
    deps.runner = runner
    out = pipeline.execute_run(run.id, deps)
    final = deps.repo.get_run(run.id)
    assert out.status is RunStatus.failed and final.status is RunStatus.failed and final.error.startswith("Run orphaned")
    assert not any(c.name.endswith("simpleFoam") for c in runner.calls)  # pipeline stopped, no later stage
    assert deps.repo.get_result(run.id) is None
    assert runner.stopped  # container stopped
    assert final.log_key is not None  # the user still gets the log


def test_worker_does_not_publish_or_save_result_if_finalised_before_final_update(tmp_path):
    deps, run, _ = _pipeline(tmp_path)
    runner = _KillOnStage(deps.repo, run.id, "pvpython", bus=deps.bus)
    deps.runner = runner
    pipeline.execute_run(run.id, deps)
    assert deps.repo.get_run(run.id).status is RunStatus.failed and deps.repo.get_result(run.id) is None


def test_worker_claim_loses_against_cancel_and_duplicate_delivery(tmp_path):
    deps, run, runner = _pipeline(tmp_path)
    deps.repo.transition_run(run.id, expected_from=[RunStatus.queued], status=RunStatus.cancelled, error="Cancelled by user")
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.cancelled and runner.calls == []
    # duplicate delivery: second worker sees `meshing`, not `queued`; and a lost claim race leaves no work dir
    deps2, run2, runner2 = _pipeline(tmp_path)
    deps2.repo.transition_run(run2.id, expected_from=[RunStatus.queued], status=RunStatus.meshing)
    assert pipeline.execute_run(run2.id, deps2).status is RunStatus.meshing and runner2.calls == []
    assert not (tmp_path / str(run2.id)).exists()


def test_worker_claim_race_returns_without_touching_anything(tmp_path):
    deps, run, runner = _pipeline(tmp_path)
    orig = deps.repo.transition_run

    def racing(rid, **kw):  # the cancel lands between the worker's read and its claim
        orig(rid, status=RunStatus.cancelled)
        return orig(rid, **kw)

    deps.repo.transition_run = racing
    out = pipeline.execute_run(run.id, deps)
    assert out.status is RunStatus.cancelled and runner.calls == [] and not (tmp_path / str(run.id)).exists()


def test_heartbeat_thread_sets_lost_on_zero_rows(tmp_path):
    deps, run, _ = _pipeline(tmp_path)
    deps.cfg.heartbeat_interval_s = 0.05
    ctx = pipeline.RunContext(deps=deps, run=run, case=None, dir=tmp_path, deadline=1e18)
    deps.repo.transition_run(run.id, status=RunStatus.failed)
    stop = threading.Event()
    t = threading.Thread(target=pipeline._heartbeat_loop, args=(ctx, stop))
    t.start()
    t.join(timeout=3)
    assert ctx.lost.is_set() and not t.is_alive() and ctx.should_cancel()  # the container watchdog will kill the container
    with pytest.raises(pipeline.RunLost):
        ctx.check_cancel()


def test_heartbeat_thread_refreshes_updated_at_independent_of_output(tmp_path):
    deps, run, _ = _pipeline(tmp_path)
    deps.cfg.heartbeat_interval_s = 0.05
    ctx = pipeline.RunContext(deps=deps, run=run, case=None, dir=tmp_path, deadline=1e18)
    deps.repo.transition_run(run.id, status=RunStatus.solving)
    t0 = deps.repo.get_run(run.id).updated_at
    stop = threading.Event()
    t = threading.Thread(target=pipeline._heartbeat_loop, args=(ctx, stop))
    t.start()
    import time
    time.sleep(0.4)
    stop.set()
    t.join(timeout=3)
    got = deps.repo.get_run(run.id)
    assert got.updated_at > t0 and got.status is RunStatus.solving and not ctx.lost.is_set()


# ------------------------------------------------------------------ queued SLA
def test_queued_sla_with_and_without_inspect_answer():
    repo = InMemoryRepository()
    lost = _run(repo, RunStatus.queued, 45)
    alive = _run(repo, RunStatus.queued, 45)
    young = _run(repo, RunStatus.queued, 5)
    ids = lambda: {str(alive.id)}  # noqa: E731
    out = reap_stuck_queued(repo, InMemoryEventBus(), sla=timedelta(minutes=30), queued_task_ids=ids, now=NOW)
    assert [r.id for r in out] == [lost.id]
    got = repo.get_run(lost.id)
    assert got.status is RunStatus.failed and got.error == QUEUED_LOST_MSG
    assert repo.get_run(alive.id).status is RunStatus.queued and repo.get_run(young.id).status is RunStatus.queued
    assert repo.count_active_runs("u") == 2  # slot of the lost run is free

    # inspect did not answer (None) or raised: NOT lost under the normal SLA ...
    assert reap_stuck_queued(repo, sla=timedelta(minutes=30), hard_sla=timedelta(hours=4), queued_task_ids=lambda: None, now=NOW) == []

    def boom():
        raise RuntimeError("broker down")

    assert reap_stuck_queued(repo, sla=timedelta(minutes=30), hard_sla=timedelta(hours=4), queued_task_ids=boom, now=NOW) == []
    # ... only the much longer hard SLA applies
    ancient = _run(repo, RunStatus.queued, 5 * 60)
    out = reap_stuck_queued(repo, sla=timedelta(minutes=30), hard_sla=timedelta(hours=4), queued_task_ids=lambda: None, now=NOW)
    assert [r.id for r in out] == [ancient.id]


def test_queued_reaper_is_conditional_on_queued(repo):
    r = _run(repo, RunStatus.queued, 45)
    real = repo.list_runs_by_status

    def listed(st):
        out = real(st)
        repo.transition_run(r.id, expected_from=[RunStatus.queued], status=RunStatus.meshing)  # a worker claims it right after the listing
        return out

    repo.list_runs_by_status = listed
    assert reap_stuck_queued(repo, sla=timedelta(minutes=30), queued_task_ids=lambda: set(), now=NOW) == []
    assert repo.get_run(r.id).status is RunStatus.meshing


# ------------------------------------------------------------------ API cancel vs worker claim
def test_api_cancel_of_queued_run_is_conditional(client, env):
    from .conftest import CASE_BODY
    pid = client.post("/api/projects", json={"name": "P"}).json()["id"]
    case = client.post(f"/api/projects/{pid}/cases", json=CASE_BODY).json()
    run = client.post(f"/api/cases/{case['id']}/runs").json()
    orig = env.repo.transition_run
    env.repo.transition_run = lambda rid, **kw: (orig(rid, status=RunStatus.meshing), orig(rid, **kw))[1]  # worker claims first
    r = client.delete(f"/api/runs/{run['id']}")
    assert r.status_code == 202 and r.json()["status"] == "meshing"  # not overwritten with `cancelled`
    assert env.bus.is_cancel_requested(uuid.UUID(run["id"]))  # the worker will stop cooperatively
