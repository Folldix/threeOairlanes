import os

from celery import Celery

BROKER = os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/0")

app = Celery("aerotunnel", broker=BROKER, backend=os.getenv("CELERY_RESULT_BACKEND", BROKER), include=["worker.tasks"])
app.conf.task_time_limit = 30 * 60 + 90  # hard kill after the soft limit
app.conf.task_soft_time_limit = 30 * 60 + 30  # pipeline enforces its own 30 min deadline first
app.conf.worker_prefetch_multiplier = 1
app.conf.task_acks_late = True
app.conf.task_reject_on_worker_lost = False  # a crashed run must not be silently re-run

# Maintenance (reaper, retention purge) runs on its own queue/worker: the solver worker has concurrency 1 and is
# busy for up to 30 min, so periodic tasks queued behind it would starve exactly when they are needed.
app.conf.task_routes = {"worker.tasks.reap_orphans": {"queue": "maintenance"}, "worker.tasks.purge_expired_artifacts": {"queue": "maintenance"}}
app.conf.beat_schedule = {
    "reap-orphan-runs": {"task": "worker.tasks.reap_orphans", "schedule": float(os.getenv("REAPER_INTERVAL_S", "60"))},
    "purge-expired-artifacts": {"task": "worker.tasks.purge_expired_artifacts", "schedule": float(os.getenv("PURGE_INTERVAL_S", str(6 * 3600)))},
}
app.conf.beat_schedule_filename = os.getenv("CELERY_BEAT_SCHEDULE", "/tmp/celerybeat-schedule")
