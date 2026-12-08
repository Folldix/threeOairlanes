"""Object storage (MinIO / S3) abstraction. Files only travel via signed URLs."""
from __future__ import annotations

import io
from datetime import datetime, timedelta, timezone
from typing import BinaryIO, Iterator, Protocol

from .config import Settings, settings


class Storage(Protocol):
    def presign_put(self, key: str, *, content_type: str = "application/octet-stream", expires: int | None = None) -> str: ...
    def presign_get(self, key: str, *, expires: int | None = None) -> str: ...
    def head_size(self, key: str) -> int | None: ...  # None if the object does not exist
    def get_bytes(self, key: str, *, max_bytes: int | None = None) -> bytes: ...
    def put_bytes(self, key: str, data: bytes, *, content_type: str = "application/octet-stream") -> None: ...
    def delete(self, key: str) -> None: ...
    def open_stream(self, key: str) -> BinaryIO: ...  # sequential reader; caller closes
    def copy(self, src: str, dst: str) -> None: ...  # server-side, atomic snapshot of src
    def list_objects(self, prefix: str = "") -> Iterator[tuple[str, datetime]]: ...  # (key, last_modified UTC)


# ---- key layout (single place so API and worker agree) ----
def geometry_upload_key(geometry_id) -> str:
    """Target of the presigned PUT. Mutable by the client until `complete`, so NEVER read it after that."""
    return f"geometries/{geometry_id}/upload.stl"


def geometry_staging_key(geometry_id) -> str:
    return f"geometries/{geometry_id}/staging.stl"


def geometry_key(geometry_id, sha256: str) -> str:
    """Immutable content-addressed object (no presigned PUT is ever issued for it)."""
    return f"geometries/{geometry_id}/{sha256}.stl"


def run_key(run_id, *parts: str) -> str:
    return "/".join(["runs", str(run_id), *parts])


LIFECYCLE_RULE_ID = "expire-artifacts"


class S3Storage:
    def __init__(self, cfg: Settings = settings) -> None:
        import boto3
        from botocore.config import Config

        common = dict(
            aws_access_key_id=cfg.s3_access_key,
            aws_secret_access_key=cfg.s3_secret_key,
            region_name=cfg.s3_region,
            config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
        )
        self._cfg = cfg
        self._bucket = cfg.s3_bucket
        self._internal = boto3.client("s3", endpoint_url=cfg.s3_endpoint, **common)
        # Presigning is offline (no request), so the public endpoint need not be reachable from here.
        self._public = boto3.client("s3", endpoint_url=cfg.s3_public_endpoint, **common)

    def ensure_bucket(self) -> None:
        """Create the bucket and set the 30-day expiry lifecycle rule. Call at service start."""
        from botocore.exceptions import ClientError

        try:
            self._internal.head_bucket(Bucket=self._bucket)
        except ClientError:
            self._internal.create_bucket(Bucket=self._bucket)
        self._internal.put_bucket_lifecycle_configuration(
            Bucket=self._bucket,
            LifecycleConfiguration={"Rules": [{
                "ID": LIFECYCLE_RULE_ID,
                "Status": "Enabled",
                "Filter": {"Prefix": ""},
                "Expiration": {"Days": self._cfg.retention_days},
            }]},
        )
        if self.lifecycle_days() != self._cfg.retention_days:  # read back: a silently ignored rule would keep data forever
            raise RuntimeError("bucket lifecycle rule was not applied")

    def lifecycle_days(self) -> int | None:
        """Expiry (days) of the retention rule currently set on the bucket, None if absent."""
        from botocore.exceptions import ClientError

        try:
            rules = self._internal.get_bucket_lifecycle_configuration(Bucket=self._bucket).get("Rules", [])
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("NoSuchLifecycleConfiguration", "NoSuchBucket"):
                return None
            raise
        for r in rules:
            if r.get("ID") == LIFECYCLE_RULE_ID and r.get("Status") == "Enabled":
                return int(r.get("Expiration", {}).get("Days", 0)) or None
        return None

    def open_stream(self, key):
        return self._internal.get_object(Bucket=self._bucket, Key=key)["Body"]

    def copy(self, src, dst):
        self._internal.copy_object(Bucket=self._bucket, Key=dst, CopySource={"Bucket": self._bucket, "Key": src})

    def list_objects(self, prefix=""):
        pager = self._internal.get_paginator("list_objects_v2")
        for page in pager.paginate(Bucket=self._bucket, Prefix=prefix):
            for o in page.get("Contents", []):
                yield o["Key"], o["LastModified"]

    def presign_put(self, key, *, content_type="application/octet-stream", expires=None):
        return self._public.generate_presigned_url(
            "put_object",
            Params={"Bucket": self._bucket, "Key": key, "ContentType": content_type},
            ExpiresIn=expires or self._cfg.signed_url_ttl,
        )

    def presign_get(self, key, *, expires=None):
        return self._public.generate_presigned_url(
            "get_object", Params={"Bucket": self._bucket, "Key": key}, ExpiresIn=expires or self._cfg.signed_url_ttl
        )

    def head_size(self, key):
        from botocore.exceptions import ClientError

        try:
            return int(self._internal.head_object(Bucket=self._bucket, Key=key)["ContentLength"])
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise

    def get_bytes(self, key, *, max_bytes=None):
        obj = self._internal.get_object(Bucket=self._bucket, Key=key)
        body = obj["Body"]
        data = body.read(max_bytes + 1) if max_bytes is not None else body.read()
        if max_bytes is not None and len(data) > max_bytes:
            raise ValueError(f"object {key} exceeds {max_bytes} bytes")
        return data

    def put_bytes(self, key, data, *, content_type="application/octet-stream"):
        self._internal.put_object(Bucket=self._bucket, Key=key, Body=data, ContentType=content_type)

    def delete(self, key):
        self._internal.delete_object(Bucket=self._bucket, Key=key)


class MemoryStorage:
    """Test double / local dev without MinIO. 'Signed' URLs are fake but deterministic."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.modified: dict[str, datetime] = {}

    def presign_put(self, key, *, content_type="application/octet-stream", expires=None):
        return f"http://storage.test/{key}?X-Amz-Signature=put&X-Amz-Expires={expires or 3600}"

    def presign_get(self, key, *, expires=None):
        return f"http://storage.test/{key}?X-Amz-Signature=get&X-Amz-Expires={expires or 3600}"

    def head_size(self, key):
        return len(self.objects[key]) if key in self.objects else None

    def get_bytes(self, key, *, max_bytes=None):
        data = self.objects[key]
        if max_bytes is not None and len(data) > max_bytes:
            raise ValueError(f"object {key} exceeds {max_bytes} bytes")
        return data

    def put_bytes(self, key, data, *, content_type="application/octet-stream"):
        self.objects[key] = bytes(data)
        self.modified[key] = datetime.now(timezone.utc)

    def delete(self, key):
        self.objects.pop(key, None)
        self.modified.pop(key, None)

    def open_stream(self, key):
        return io.BytesIO(self.objects[key])

    def copy(self, src, dst):
        self.put_bytes(dst, self.objects[src])

    def list_objects(self, prefix=""):
        for k in list(self.objects):
            if k.startswith(prefix):
                yield k, self.modified.get(k, datetime.now(timezone.utc))


def purge_expired(storage: Storage, retention_days: int, *, now: datetime | None = None) -> int:
    """Fallback for the bucket lifecycle rule: delete objects older than `retention_days`. Returns the count."""
    cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=retention_days)
    stale = [k for k, mtime in storage.list_objects("") if mtime < cutoff]
    for k in stale:
        storage.delete(k)
    return len(stale)
