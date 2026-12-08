import os

from celery import Celery

BROKER = os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/0")

app = Celery("aerotunnel", broker=BROKER, backend=os.getenv("CELERY_RESULT_BACKEND", BROKER), include=["worker.tasks"])
app.conf.task_time_limit = 30 * 60  # hard 30 min timeout
app.conf.task_soft_time_limit = 29 * 60
app.conf.worker_prefetch_multiplier = 1
app.conf.task_acks_late = True
