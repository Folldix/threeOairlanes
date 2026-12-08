import logging

from .celery_app import app

log = logging.getLogger("aerotunnel.worker")


@app.task(name="worker.tasks.run_openfoam_case")
def run_openfoam_case(run_id: str) -> dict:
    """STUB. Real pipeline later: queued -> meshing -> solving -> postprocessing -> done."""
    log.info("run_openfoam_case(%s): stub, no OpenFOAM executed", run_id)
    return {"run_id": run_id, "status": "stub"}
