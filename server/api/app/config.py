import os


def _csv(name: str, default: str) -> list[str]:
    return [x.strip() for x in os.getenv(name, default).split(",") if x.strip()]


def _db_url(url: str | None) -> str | None:
    if not url:
        return None
    # .env uses the plain libpq scheme; SQLAlchemy needs the driver (psycopg 3).
    if url.startswith("postgresql://"):
        return "postgresql+psycopg://" + url[len("postgresql://"):]
    return url


class Settings:
    broker_url: str = os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/0")
    redis_url: str = os.getenv("REDIS_URL", os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/0"))
    # Set CELERY_ENABLED=false to skip enqueueing (tests, local dev without Redis).
    celery_enabled: bool = os.getenv("CELERY_ENABLED", "true").lower() != "false"
    # Unset => InMemoryRepository (tests / quick local dev). The worker REQUIRES a shared DB.
    database_url: str | None = _db_url(os.getenv("DATABASE_URL"))

    cors_origins: list[str] = _csv("CORS_ORIGINS", "http://localhost:5173,tauri://localhost,http://tauri.localhost")

    # Object storage (MinIO / S3). s3_endpoint is used by the services inside the compose network,
    # s3_public_endpoint is baked into presigned URLs (the browser must be able to reach it).
    s3_endpoint: str = os.getenv("S3_ENDPOINT", "http://localhost:9000")
    s3_public_endpoint: str = os.getenv("S3_PUBLIC_ENDPOINT", "http://localhost:9000")
    s3_access_key: str = os.getenv("MINIO_ROOT_USER", "minioadmin")
    s3_secret_key: str = os.getenv("MINIO_ROOT_PASSWORD", "minioadmin")
    s3_bucket: str = os.getenv("MINIO_BUCKET", "aerotunnel")
    s3_region: str = os.getenv("S3_REGION", "us-east-1")
    signed_url_ttl: int = int(os.getenv("SIGNED_URL_TTL", "3600"))  # seconds (SigV4 max is 7 days)
    retention_days: int = int(os.getenv("RETENTION_DAYS", "30"))  # bucket lifecycle expiry

    # Limits
    max_stl_bytes: int = int(os.getenv("MAX_STL_BYTES", str(100 * 1024 * 1024)))
    max_stl_triangles: int = int(os.getenv("MAX_STL_TRIANGLES", "2000000"))
    max_active_runs_per_user: int = int(os.getenv("MAX_ACTIVE_RUNS_PER_USER", "1"))

    # Orphan-run reaper: an active run whose `updated_at` heartbeat (worker writes it every <= 30 s) is older than
    # this is considered dead. At worker startup a shorter grace is used (the API startup reaper uses the
    # conservative periodic threshold plus Celery inspect, never the short one).
    reaper_stale_minutes: float = float(os.getenv("REAPER_STALE_MINUTES", "10"))
    reaper_startup_stale_seconds: float = float(os.getenv("REAPER_STARTUP_STALE_SECONDS", "120"))
    # Runs stuck in `queued` (task lost by the broker/worker restart): failed after the SLA if no Celery task is found;
    # if Celery could not be asked (inspect timeout / broker unreadable) only the much longer hard SLA applies.
    reaper_queued_sla_minutes: float = float(os.getenv("REAPER_QUEUED_SLA_MINUTES", "30"))
    reaper_queued_hard_sla_minutes: float = float(os.getenv("REAPER_QUEUED_HARD_SLA_MINUTES", "240"))
    reaper_interval_s: int = int(os.getenv("REAPER_INTERVAL_S", "60"))
    purge_interval_s: int = int(os.getenv("PURGE_INTERVAL_S", str(6 * 3600)))


settings = Settings()
