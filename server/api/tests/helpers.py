import numpy as np


class FakeQueue:
    def __init__(self, ok: bool = True):
        self.ok = ok
        self.enqueued: list[str] = []
        self.revoked: list[str] = []

    def enqueue(self, run_id):
        if self.ok:
            self.enqueued.append(run_id)
        return self.ok

    def revoke(self, run_id):
        self.revoked.append(run_id)


def cube_stl(size: float = 1.0, drop_last: bool = False) -> bytes:
    """Binary STL of an axis-aligned cube centred at the origin (12 triangles, closed)."""
    h = size / 2
    v = np.array([[x, y, z] for x in (-h, h) for y in (-h, h) for z in (-h, h)], dtype=np.float32)
    # vertex index = 4*ix + 2*iy + iz
    quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    tris = []
    for a, b, c, d in quads:
        tris += [(a, b, c), (a, c, d)]
    if drop_last:
        tris = tris[:-1]
    arr = v[np.array(tris)]
    return binary_stl(arr)


def binary_stl(tris: np.ndarray) -> bytes:
    rec = np.zeros(len(tris), dtype=np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")]))
    rec["v"] = tris
    return b"test".ljust(80, b"\0") + len(tris).to_bytes(4, "little") + rec.tobytes()


def ascii_stl(tris: np.ndarray) -> bytes:
    out = ["solid t"]
    for t in tris:
        out.append("facet normal 0 0 0\n outer loop")
        out += [f"  vertex {x} {y} {z}" for x, y, z in t]
        out.append(" endloop\nendfacet")
    out.append("endsolid t")
    return "\n".join(out).encode()
