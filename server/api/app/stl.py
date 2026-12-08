"""Server-side STL parsing and validation (numpy only).

Closedness rule: after welding identical vertices, every undirected edge must be shared by
exactly 2 non-degenerate triangles. Edges with 1 triangle are "open", with >2 "non-manifold".
"""
from __future__ import annotations

import hashlib
import io
import re
from typing import BinaryIO

import numpy as np

from .models import StlValidation

_VERTEX_RE = re.compile(rb"vertex[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)", re.IGNORECASE)
_REC = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")])
_CHUNK = 1 << 20
_MAX_LINE = 1 << 16  # a "line" longer than this without a newline is not an STL


class StlError(ValueError):
    pass


class StlTooLarge(StlError):
    """More triangles than allowed; parsing stopped early. `count` = triangles seen so far (lower bound for ASCII)."""

    def __init__(self, count: int, limit: int) -> None:
        super().__init__(f"too many triangles: at least {count}, limit is {limit}")
        self.count, self.limit = count, limit


def detect_encoding(data: bytes) -> str:
    """Binary iff the length matches 84 + 50*N exactly (many binary files start with 'solid')."""
    return _sniff(data[:84], len(data))


def _sniff(head: bytes, size: int) -> str:
    if len(head) >= 84 and size == 84 + 50 * int.from_bytes(head[80:84], "little"):
        return "binary"
    if head.lstrip()[:5].lower() == b"solid":
        return "ascii"
    raise StlError("not a valid binary or ASCII STL (size/header mismatch)")


def _read_exact(fp: BinaryIO, n: int) -> bytes:
    parts, left = [], n
    while left > 0:
        b = fp.read(min(left, _CHUNK))
        if not b:
            break
        parts.append(b)
        left -= len(b)
    return b"".join(parts)


def parse_stl_stream(fp: BinaryIO, size: int, *, max_triangles: int | None = None) -> tuple[np.ndarray, str]:
    """Sequential parse with bounded memory. `size` = total byte length (known from HEAD / len()).

    Binary: the triangle count comes from the header and is checked BEFORE the body is read.
    ASCII: vertices are converted chunk by chunk and parsing stops as soon as max_triangles is exceeded,
    so a hostile file cannot make us allocate more than ~max_triangles*36 bytes (+ one 1 MiB chunk).
    """
    head = _read_exact(fp, 84)
    enc = _sniff(head, size)
    if enc == "binary":
        n = int.from_bytes(head[80:84], "little")
        if max_triangles is not None and n > max_triangles:
            raise StlTooLarge(n, max_triangles)
        body = _read_exact(fp, 50 * n)
        if len(body) != 50 * n:
            raise StlError("binary STL is truncated")
        return np.frombuffer(body, dtype=_REC, count=n)["v"].astype(np.float32), enc

    limit_v = None if max_triangles is None else 3 * max_triangles
    parts: list[np.ndarray] = []
    total = 0
    carry = head
    while True:
        chunk = fp.read(_CHUNK)
        buf = carry + chunk
        if chunk:
            cut = buf.rfind(b"\n")
            if cut < 0:
                if len(buf) > _MAX_LINE:
                    raise StlError("ASCII STL contains an over-long line")
                carry = buf
                continue
            buf, carry = buf[: cut + 1], buf[cut + 1:]
            if len(carry) > _MAX_LINE:
                raise StlError("ASCII STL contains an over-long line")
        else:
            carry = b""
        try:
            vals = [(float(a), float(b), float(c)) for a, b, c in _VERTEX_RE.findall(buf)]
        except ValueError as exc:
            raise StlError("ASCII STL contains a non-numeric vertex") from exc
        if vals:
            total += len(vals)
            if limit_v is not None and total > limit_v:
                raise StlTooLarge(total // 3, max_triangles)  # type: ignore[arg-type]
            parts.append(np.asarray(vals, dtype=np.float32))
        if not chunk:
            break
    if total % 3:
        raise StlError("ASCII STL vertex count is not a multiple of 3")
    if total == 0:
        raise StlError("not a valid binary or ASCII STL (no facets)")
    return np.concatenate(parts).reshape(-1, 3, 3), enc


def parse_stl(data: bytes, *, max_triangles: int | None = None) -> tuple[np.ndarray, str]:
    """Returns (triangles float32 array of shape (n, 3, 3), encoding)."""
    return parse_stl_stream(io.BytesIO(data), len(data), max_triangles=max_triangles)


def write_binary_stl(tris: np.ndarray) -> bytes:
    n = len(tris)
    rec = np.zeros(n, dtype=_REC)
    rec["v"] = tris
    return b"aerotunnel".ljust(80, b"\0") + n.to_bytes(4, "little") + rec.tobytes()


def validate_stl(data: bytes, *, max_bytes: int, max_triangles: int) -> StlValidation:
    return validate_stl_stream(io.BytesIO(data), len(data), max_bytes=max_bytes, max_triangles=max_triangles)


def validate_stl_stream(fp: BinaryIO, size: int, *, max_bytes: int, max_triangles: int) -> StlValidation:
    errors: list[str] = []
    if size > max_bytes:
        return StlValidation(ok=False, size_bytes=size, errors=[f"file is {size} bytes, limit is {max_bytes}"])
    try:
        tris, enc = parse_stl_stream(fp, size, max_triangles=max_triangles)
    except StlTooLarge as exc:
        return StlValidation(ok=False, size_bytes=size, triangles=exc.count, errors=[str(exc)])
    except StlError as exc:
        return StlValidation(ok=False, size_bytes=size, errors=[str(exc)])
    n = len(tris)
    rep: dict = dict(encoding=enc, size_bytes=size, triangles=n)
    if n == 0:
        return StlValidation(ok=False, errors=["STL contains no triangles"], **rep)
    if n > max_triangles:
        return StlValidation(ok=False, errors=[f"{n} triangles, limit is {max_triangles}"], **rep)
    if not np.isfinite(tris).all():
        return StlValidation(ok=False, errors=["STL contains NaN/Inf coordinates"], **rep)

    flat = tris.reshape(-1, 3)
    mn, mx = flat.min(axis=0), flat.max(axis=0)
    rep["bounds"] = tuple(float(v) for v in (*mn, *mx))
    # Weld identical vertices (exact float32 equality; STL repeats vertices verbatim).
    uniq, inv = np.unique(flat, axis=0, return_inverse=True)
    idx = inv.reshape(-1, 3)
    rep["vertices"] = len(uniq)
    nondeg = (idx[:, 0] != idx[:, 1]) & (idx[:, 1] != idx[:, 2]) & (idx[:, 0] != idx[:, 2])
    degenerate = int((~nondeg).sum())
    rep["degenerate_triangles"] = degenerate
    idx = idx[nondeg]
    edges = np.concatenate([idx[:, [0, 1]], idx[:, [1, 2]], idx[:, [2, 0]]])
    edges.sort(axis=1)
    _, counts = np.unique(edges, axis=0, return_counts=True)
    open_e = int((counts == 1).sum())
    nonman = int((counts > 2).sum())
    rep["open_edges"], rep["non_manifold_edges"] = open_e, nonman
    closed = open_e == 0 and nonman == 0 and len(idx) > 0
    rep["closed"] = closed
    if degenerate:
        errors.append(f"{degenerate} degenerate triangles")
    if open_e:
        errors.append(f"mesh is not closed: {open_e} edges belong to only 1 triangle")
    if nonman:
        errors.append(f"non-manifold mesh: {nonman} edges belong to more than 2 triangles")
    return StlValidation(ok=closed and not degenerate, errors=errors, **rep)


class HashingReader:
    """Wraps a binary stream and SHA-256-hashes every byte read through it (single pass with validation)."""

    def __init__(self, fp: BinaryIO) -> None:
        self._fp = fp
        self._h = hashlib.sha256()
        self.bytes_read = 0

    def read(self, n: int = -1) -> bytes:
        b = self._fp.read(n)
        self._h.update(b)
        self.bytes_read += len(b)
        return b

    def drain(self) -> None:
        """Consume the rest (validation may stop early) so the digest covers the whole object."""
        while self.read(_CHUNK):
            pass

    def hexdigest(self) -> str:
        return self._h.hexdigest()
