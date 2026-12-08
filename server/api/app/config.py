import os


class Settings:
    broker_url: str = os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/0")
    # Set CELERY_ENABLED=false to skip enqueueing (tests, local dev without Redis).
    celery_enabled: bool = os.getenv("CELERY_ENABLED", "true").lower() != "false"


settings = Settings()
