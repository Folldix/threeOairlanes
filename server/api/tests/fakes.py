"""FakeRunner: stands in for Docker. Writes the files each real tool would produce."""
import json
from pathlib import Path

import numpy as np

from worker.runner import ContainerResult

SOLVER_LOG = """\
Time = {t}

smoothSolver:  Solving for Ux, Initial residual = {r}, Final residual = 1e-06, No Iterations 2
smoothSolver:  Solving for Uy, Initial residual = 0.5, Final residual = 1e-06, No Iterations 2
GAMG:  Solving for p, Initial residual = 0.1, Final residual = 1e-3, No Iterations 4
bounding omega, min: -1 max: 100 average: 10
smoothSolver:  Solving for omega, Initial residual = 0.01, Final residual = 1e-06, No Iterations 1
smoothSolver:  Solving for k, Initial residual = 0.02, Final residual = 1e-06, No Iterations 1
ExecutionTime = {t}.5 s  ClockTime = {t} s
"""

FORCE_DAT = """# Force coefficients
# CofR : (0 0 0)
# Time          Cm            Cd            Cl            Cl(f)         Cl(r)
1               0             1.50          0.10          0.05          0.05
2               0             1.40          0.08          0.04          0.04
3               0             1.30          0.05          0.03          0.02
"""


class FakeRunner:
    def __init__(self, fail_stage=None, cancel_at=None, bus=None, timeout_stage=None, iterations=3):
        self.fail_stage, self.cancel_at, self.bus, self.timeout_stage = fail_stage, cancel_at, bus, timeout_stage
        self.iterations = iterations
        self.calls: list = []
        self.stopped: list[str] = []

    def stop(self, name):
        self.stopped.append(name)

    def run(self, spec, on_line, should_cancel):
        stage = spec.name.rsplit("-", 1)[-1]
        self.calls.append(spec)
        assert spec.network_mode == "none"
        wd = Path(spec.workdir)
        on_line(f"fake {stage} start")
        if stage == self.timeout_stage:
            return ContainerResult(137, timed_out=True)
        if stage == self.fail_stage:
            on_line("FOAM FATAL ERROR: boom")
            return ContainerResult(1)
        if stage == "snappyHexMesh":
            (wd / "constant" / "polyMesh").mkdir(parents=True, exist_ok=True)
        if stage == "simpleFoam":
            for t in range(1, self.iterations + 1):
                if stage == self.cancel_at and t == 2:
                    self.bus.request_cancel(wd.name)
                if should_cancel():
                    return ContainerResult(137, cancelled=True)
                for ln in SOLVER_LOG.format(t=t, r=f"{1 / t:.3g}").splitlines():
                    on_line(ln)
            d = wd / "postProcessing" / "forceCoeffs" / "0"
            d.mkdir(parents=True)
            (d / "coefficient.dat").write_text(FORCE_DAT)
        if stage == "pvpython":
            out = wd / "_pv" / "out"
            cfg = json.loads((wd / "_pv" / "config.json").read_text())
            for sub in ("slices", "surface", "vtk"):
                (out / sub).mkdir(parents=True, exist_ok=True)
            for s in cfg["slices"]:
                rows, cols = s["shape"]
                np.arange(rows * cols, dtype="<f4").tofile(out / "slices" / f"Umag_{s['axis']}.bin")
                (out / "slices" / f"Umag_{s['axis']}.json").write_text(json.dumps(
                    {"field": "Umag", "units": "m/s", "axis": s["axis"], "shape": s["shape"], "bounds": s["bounds"], "dtype": "float32",
                     "byte_length": rows * cols * 4}))
            np.savez(out / "surface" / "model_raw.npz", points=np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0]], dtype=np.float32),
                     tris=np.array([[0, 1, 2]], dtype=np.uint32), cp=np.array([1.0, -0.5, 0.2], dtype=np.float32))
            (out / "vtk" / "internal.vtu").write_text("<VTKFile/>")
            (out / "vtk" / "model.vtp").write_text("<VTKFile/>")
        return ContainerResult(0)
