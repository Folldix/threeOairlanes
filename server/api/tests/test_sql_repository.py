from app.models import Case, CaseCreate, Geometry, GeometryStatus, Project, Result, Run, RunStatus, SolverBackendKind
from app.sql_repository import SqlRepository

from .conftest import CASE_BODY


def test_sql_repository_roundtrip():
    repo = SqlRepository("sqlite+pysqlite:///:memory:")
    p = repo.add_project(Project(name="P"))
    assert repo.get_project(p.id) == p and repo.list_projects() == [p]
    c = repo.add_case(Case(project_id=p.id, **CaseCreate(**CASE_BODY).model_dump()))
    assert repo.get_case(c.id) == c and repo.list_cases(p.id) == [c]
    g = repo.add_geometry(Geometry(project_id=p.id, name="g", size_bytes=10))
    repo.save_geometry(g.model_copy(update={"status": GeometryStatus.valid}))
    assert repo.get_geometry(g.id).status.value == "valid"

    r = repo.add_run(Run(case_id=c.id, backend=SolverBackendKind.openfoam, user_id="u1"))
    assert repo.count_active_runs("u1") == 1 and repo.count_active_runs("u2") == 0
    repo.save_run(r.model_copy(update={"status": RunStatus.solving, "progress": 0.4}))
    assert repo.count_active_runs("u1") == 1 and repo.get_run(r.id).progress == 0.4
    repo.save_run(r.model_copy(update={"status": RunStatus.done}))
    assert repo.count_active_runs("u1") == 0

    repo.save_result(Result(run_id=r.id, cd=1.0))
    repo.save_result(Result(run_id=r.id, cd=2.0))
    assert repo.get_result(r.id).cd == 2.0
    assert repo.get_project(r.id) is None
