"""Incremental parser for the simpleFoam log: per-iteration initial residuals and progress."""
from __future__ import annotations

import re
from dataclasses import dataclass, field

_TIME = re.compile(r"^Time = (\d+(?:\.\d+)?)s?\s*$")
_SOLVE = re.compile(r"Solving for (\w+), Initial residual = ([0-9.eE+\-]+|nan|inf)")
_CONVERGED = re.compile(r"SIMPLE solution converged in (\d+) iterations")


@dataclass
class IterationSnapshot:
    iteration: int
    residuals: dict[str, float]


@dataclass
class SimpleFoamLogParser:
    """feed(line) returns an IterationSnapshot when an iteration completes (the next 'Time =' line or ExecutionTime)."""

    iteration: int = 0
    converged_at: int | None = None
    _current: dict[str, float] = field(default_factory=dict)
    _open: bool = False

    def feed(self, line: str) -> IterationSnapshot | None:
        line = line.rstrip("\r\n")
        if (m := _CONVERGED.search(line)):
            self.converged_at = int(m.group(1))
            return self._flush()
        if (m := _TIME.match(line)):
            snap = self._flush()
            self.iteration = int(float(m.group(1)))
            self._open = True
            return snap
        if self._open and (m := _SOLVE.search(line)):
            try:
                val = float(m.group(2))
            except ValueError:
                val = float("nan")
            # keep the first solve per field in an iteration (e.g. p is solved once with consistent SIMPLE)
            self._current.setdefault(m.group(1), val)
            return None
        if line.startswith("ExecutionTime ="):
            return self._flush()
        return None

    def _flush(self) -> IterationSnapshot | None:
        if not self._open or not self._current:
            self._current = {}
            return None
        snap = IterationSnapshot(self.iteration, dict(self._current))
        self._current = {}
        self._open = False
        return snap


def finite_residuals(res: dict[str, float]) -> dict[str, float]:
    """JSON-safe: drops nan/inf."""
    return {k: v for k, v in res.items() if v == v and v not in (float("inf"), float("-inf"))}
