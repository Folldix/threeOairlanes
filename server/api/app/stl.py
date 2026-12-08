"""Server-side STL parsing and validation (numpy only).

Closedness rule: after welding identical vertices, every undirected edge must be shared by
exactly 2 non-degenerate triangles. Edges with 1 triangle are "open", with >2 "non-manifold".
"""
from __future__ import annotations

import re

import numpy as np

from .models import StlValidation

_VERTEX_RE = re.compile(rb"vertex\s+(\S+)\s+(\S+)\s+(\S+)", re.IGNORECASE)


class StlError(ValueError):
    pass


def detect_encoding(data: bytes) -> str:
    """Binary iff the length matches 84 + 50*N exactly (many binary files start with 'solid')."""
    if len(data) >= 84:
        n = int.from_bytes(data[80:84], "little")
        if len(data) == 84 + 50 * n:
            return "binary"
    if data.lstrip()[:5].lower() == b"solid" and b"facet" in data[:4096 + len(data) // 2]:
        return "ascii"
    raise StlError("not a valid binary or ASCII STL (size/header mismatch)")


def parse_stl(data: bytes) -> tuple[np.ndarray, str]:
    """Returns (triangles float32 array of shape (n, 3, 3), encoding)."""
    enc = detect_encoding(data)
    if enc == "binary":
        n = int.from_bytes(data[80:84], "little")
        rec = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")])
        tris = np.frombuffer(data, dtype=rec, count=n, offset=84)["v"].astype(np.float32)
    else:
        try:
            vals = [(float(a), float(b), float(c)) for a, b, c in _VERTEX_RE.findall(data)]
        except ValueError as exc:
            raise StlError("ASCII STL contains a non-numeric vertex") from exc
        if len(vals) % 3:
            raise StlError("ASCII STL vertex count is not a multiple of 3")
        tris = np.asarray(vals, dtype=np.float32).reshape(-1, 3, 3)
    return tris, enc


def write_binary_stl(tris: np.ndarray) -> bytes:
    n = len(tris)
    rec = np.zeros(n, dtype=np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")]))
    rec["v"] = tris
    return b"aerotunnel".ljust(80, b"\0") + n.to_bytes(4, "little") + rec.tobytes()


def validate_stl(data: bytes, *, max_bytes: int, max_triangles: int) -> StlValidation:
    errors: list[str] = []
    if len(data) > max_bytes:
        return StlValidation(ok=False, size_bytes=len(data), errors=[f"file is {len(data)} bytes, limit is {max_bytes}"])
    try:
        tris, enc = parse_stl(data)
    except StlError as exc:
        return StlValidation(ok=False, size_bytes=len(data), errors=[str(exc)])
    n = len(tris)
    rep: dict = dict(encoding=enc, size_bytes=len(data), triangles=n)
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
