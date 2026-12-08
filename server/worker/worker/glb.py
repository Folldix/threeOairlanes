"""Minimal GLB writer: triangle mesh + per-vertex custom attribute `_CP` (glTF 2.0)."""
from __future__ import annotations

import json
import struct

import numpy as np


def write_glb_with_cp(points: np.ndarray, tris: np.ndarray, cp: np.ndarray) -> bytes:
    pts = np.ascontiguousarray(points, dtype="<f4").reshape(-1, 3)
    idx = np.ascontiguousarray(tris, dtype="<u4").reshape(-1)
    cpv = np.ascontiguousarray(cp, dtype="<f4").reshape(-1)
    if len(cpv) != len(pts):
        raise ValueError("cp must have one value per vertex")
    if len(idx) and int(idx.max()) >= len(pts):
        raise ValueError("triangle index out of range")
    finite = cpv[np.isfinite(cpv)]
    cp_min, cp_max = (float(finite.min()), float(finite.max())) if len(finite) else (0.0, 0.0)
    cpv = np.nan_to_num(cpv, nan=0.0)

    chunks = [idx.tobytes(), pts.tobytes(), cpv.tobytes()]  # each 4-byte aligned
    offs = [0]
    for c in chunks:
        offs.append(offs[-1] + len(c))
    doc = {
        "asset": {"version": "2.0", "generator": "aerotunnel-worker"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "model"}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "_CP": 2}, "indices": 0, "mode": 4}]}],
        "accessors": [
            {"bufferView": 0, "componentType": 5125, "count": len(idx), "type": "SCALAR"},
            {"bufferView": 1, "componentType": 5126, "count": len(pts), "type": "VEC3",
             "min": pts.min(axis=0).tolist() if len(pts) else [0, 0, 0], "max": pts.max(axis=0).tolist() if len(pts) else [0, 0, 0]},
            {"bufferView": 2, "componentType": 5126, "count": len(cpv), "type": "SCALAR", "min": [cp_min], "max": [cp_max]},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offs[0], "byteLength": len(chunks[0]), "target": 34963},
            {"buffer": 0, "byteOffset": offs[1], "byteLength": len(chunks[1]), "target": 34962},
            {"buffer": 0, "byteOffset": offs[2], "byteLength": len(chunks[2]), "target": 34962},
        ],
        "buffers": [{"byteLength": offs[-1]}],
        "extras": {"cp_range": [cp_min, cp_max], "attribute": "_CP"},
    }
    j = json.dumps(doc, separators=(",", ":")).encode()
    j += b" " * (-len(j) % 4)
    bin_ = b"".join(chunks)
    total = 12 + 8 + len(j) + 8 + len(bin_)
    return (struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<I4s", len(j), b"JSON") + j
            + struct.pack("<I4s", len(bin_), b"BIN\0") + bin_)


def read_glb_json(data: bytes) -> dict:
    magic, version, length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2 or length != len(data):
        raise ValueError("not a valid GLB")
    jlen, jtype = struct.unpack_from("<I4s", data, 12)
    if jtype != b"JSON":
        raise ValueError("first chunk is not JSON")
    return json.loads(data[20:20 + jlen])
