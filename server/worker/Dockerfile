# Build context is server/ (see docker-compose.yml): the worker shares the `app` package
# (models, repository, storage, events) with the API so the Case/Run schema has one definition.
# The worker itself needs NO OpenFOAM/ParaView: it starts them as sibling containers via the Docker socket.
FROM python:3.12-slim
WORKDIR /srv
ENV PYTHONPATH=/srv PYTHONUNBUFFERED=1
COPY worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY api/app ./app
COPY worker/worker ./worker
CMD ["celery", "-A", "worker.celery_app", "worker", "--loglevel=INFO", "--concurrency=1"]
