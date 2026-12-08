import os

from celery import Celery

BROKER = os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/0")

app = Celery("aerotunnel", broker=BROKER, backend=os.getenv("CELERY_RESULT_BACKEND", BROKER), include=["worker.tasks"])
app.conf.task_time_limit = 30 * 60 + 90  # hard kill after the soft limit
app.conf.task_soft_time_limit = 30 * 60 + 30  # pipeline enforces its own 30 min deadline first
app.conf.worker_prefetch_multiplier = 1
app.conf.task_acks_late = True
app.conf.task_reject_on_worker_lost = False  # a crashed run must not be silently re-run
