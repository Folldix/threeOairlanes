"""Object storage (MinIO / S3) abstraction. Files only travel via signed URLs."""
from __future__ import annotations

from typing import Protocol

from .config import Settings, settings


class Storage(Protocol):
    def presign_put(self, key: str, *, content_type: str = "application/octet-stream", expires: int | None = None) -> str: ...
    def presign_get(self, key: str, *, expires: int | None = None) -> str: ...
    def head_size(self, key: str) -> int | None: ...  # None if the object does not exist
    def get_bytes(self, key: str, *, max_bytes: int | None = None) -> bytes: ...
    def put_bytes(self, key: str, data: bytes, *, content_type: str = "application/octet-stream") -> None: ...
    def delete(self, key: str) -> None: ...


# ---- key layout (single place so API and worker agree) ----
def geometry_key(geometry_id) -> str:
    return f"geometries/{geometry_id}/source.stl"


def run_key(run_id, *parts: str) -> str:
    return "/".join(["runs", str(run_id), *parts])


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
                "ID": "expire-artifacts",
                "Status": "Enabled",
                "Filter": {"Prefix": ""},
                "Expiration": {"Days": self._cfg.retention_days},
            }]},
        )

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

    def delete(self, key):
        self.objects.pop(key, None)
