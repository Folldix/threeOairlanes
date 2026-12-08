"""forceCoeffs postProcessing output -> rows / CSV."""
from __future__ import annotations

import math

# columns we keep, mapped from the header names used by OpenFOAM ESI
_WANTED = {"Cd": "cd", "Cl": "cl", "Cs": "cs"}


def parse_force_coeffs(text: str) -> list[dict[str, float]]:
    """Parses postProcessing/forceCoeffs/<t>/coefficient.dat (or forceCoeffs.dat). Header-driven."""
    cols: list[str] | None = None
    rows: list[dict[str, float]] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            toks = line.lstrip("#").split()
            if toks and toks[0] == "Time":
                cols = toks
            continue
        if cols is None:
            continue
        parts = line.split()
        if len(parts) < len(cols):
            continue
        try:
            vals = dict(zip(cols, (float(p) for p in parts)))
        except ValueError:
            continue
        row = {"step": vals["Time"]}
        for src, dst in _WANTED.items():
            if src in vals and math.isfinite(vals[src]):
                row[dst] = vals[src]
        if "cs" in row:
            # OpenFOAM's side axis is e2 = l x d; the client/API convention is s = d x l (= +z at 0 deg) -> flip.
            row["cs"] = -row["cs"] + 0.0
        if "cd" in row and "cl" in row:
            rows.append(row)
    return rows


def to_csv(rows: list[dict[str, float]]) -> str:
    out = ["step,cd,cl,cs"]
    for r in rows:
        out.append(f"{int(r['step'])},{r['cd']:.8g},{r['cl']:.8g},{r['cs']:.8g}" if "cs" in r else f"{int(r['step'])},{r['cd']:.8g},{r['cl']:.8g},")
    return "\n".join(out) + "\n"
