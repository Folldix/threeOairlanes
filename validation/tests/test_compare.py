"""Тести compare.py на синтетичних даних (без GPU/OpenFOAM): `python -m unittest discover validation/tests`."""
import csv
import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import compare  # noqa: E402

CASE = {
    "case": "demo", "title": "Demo",
    "runs": [{"id": "a0", "re": 100, "alpha_deg": 0}, {"id": "a5", "re": 100, "alpha_deg": 5}, {"id": "a10", "re": 100, "alpha_deg": 10}],
    "references": [
        {"run": "a0", "metric": "cd", "value": 1.0, "tol_rel": 0.1, "gate": True, "source": "x"},
        {"run": "a5", "metric": "cl", "value": 0.5, "tol_abs": 0.05, "gate": False, "source": "x"},
    ],
    "checks": [
        {"check": "status_ok", "runs": ["a0", "a5", "a10"]},
        {"check": "monotonic_increasing", "runs": ["a0", "a5", "a10"], "metric": "cl"},
        {"check": "slope_range", "runs": ["a0", "a5", "a10"], "metric": "cl", "min": 0.02, "max": 0.115},
    ],
}


def run(i, alpha, cd, cl, status="ok"):
    return {"id": i, "re": 100, "alpha_deg": alpha, "status": status, "cd": cd, "cl": cl, "cs": 0.0, "grid": [1, 1, 1], "length_cells": 10, "tau": 0.5, "blockage": 0.01}


class CompareTests(unittest.TestCase):
    def test_reference_deviation_and_tolerance(self):
        runs = {"a0": run("a0", 0, 1.05, 0.0), "a5": run("a5", 5, 1.0, 0.56), "a10": run("a10", 10, 1.1, 1.0)}
        rows = compare.evaluate_references(CASE, runs)
        self.assertTrue(rows[0]["passed"])
        self.assertAlmostEqual(rows[0]["dev"], 0.05)
        self.assertFalse(rows[1]["passed"])  # |0.56-0.5| > 0.05
        self.assertAlmostEqual(rows[1]["dev"], 0.06)

    def test_checks_pass_and_fail(self):
        good = {"a0": run("a0", 0, 1, 0.0), "a5": run("a5", 5, 1, 0.3), "a10": run("a10", 10, 1, 0.6)}
        self.assertTrue(all(c["passed"] for c in compare.evaluate_checks(CASE, good)))
        bad = {"a0": run("a0", 0, 1, 0.0), "a5": run("a5", 5, 1, 0.9), "a10": run("a10", 10, 1, 0.6)}
        res = {c["label"]: c["passed"] for c in compare.evaluate_checks(CASE, bad)}
        self.assertFalse(res["monotonic_increasing"])
        diverged = {**good, "a5": run("a5", 5, 0, 0, status="failed")}
        diverged["a5"]["error"] = {"kind": "NonFinite"}
        out = compare.evaluate_checks(CASE, diverged)
        self.assertFalse(out[0]["passed"])
        self.assertIn("NonFinite", out[0]["detail"])
        self.assertIsNone(out[1]["passed"])  # пропущено, а не хибний PASS

    def test_missing_openfoam_is_reported_not_run(self):
        with tempfile.TemporaryDirectory() as d:
            runs = {"a0": run("a0", 0, 1, 0)}
            text, _ = compare.render_case(CASE, {"runs": list(runs.values())}, Path(d))
        self.assertIn("OpenFOAM не запускалось", text)

    def test_openfoam_force_history_tail_mean_and_deviation(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a0"
            p.mkdir()
            with (p / "force_history.csv").open("w", newline="", encoding="utf-8") as f:
                w = csv.writer(f)
                w.writerow(["step", "cd", "cl", "cs"])
                for i in range(100):
                    w.writerow([i, 5.0 if i < 50 else 1.0, 0.0, 0.0])
            of = compare.load_openfoam(p / "force_history.csv", tail=0.2)
            self.assertEqual(of["cd"], 1.0)
            text, _ = compare.render_case(CASE, {"runs": [run("a0", 0, 1.1, 0.0)]}, Path(d))
        self.assertIn("+10.0 %", text)

    def test_cli_writes_report_and_strict_exit(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "cases").mkdir()
            (d / "results").mkdir()
            (d / "cases" / "demo.json").write_text(json.dumps(CASE), encoding="utf-8")
            (d / "results" / "demo.json").write_text(json.dumps({"runs": [run("a0", 0, 2.0, 0.0), run("a5", 5, 1, 0.3), run("a10", 10, 1, 0.6)]}), encoding="utf-8")
            args = ["--cases", "demo", "--cases-dir", str(d / "cases"), "--results-dir", str(d / "results"), "--out", str(d / "r.md")]
            self.assertEqual(compare.main(args), 0)
            self.assertEqual(compare.main([*args, "--strict"]), 1)  # Cd 2.0 vs 1.0 ± 10 %
            self.assertIn("FAIL", (d / "r.md").read_text(encoding="utf-8"))

    def test_slope_and_nan(self):
        self.assertAlmostEqual(compare.fit_slope([0, 1, 2], [0, 2, 4]), 2.0)
        self.assertTrue(math.isnan(compare.fit_slope([1], [1])))

    def test_pairs_close_two_alpha_methods(self):
        case = {"case": "p", "title": "P", "runs": [], "checks": [
            {"check": "pairs_close", "pairs": [["i0", "r0"], ["i8", "r8"]], "metric": "cl", "tol_abs": 0.03, "label": "pair"}]}
        ok = {"i0": run("i0", 0, 1, 0.0), "r0": run("r0", 0, 1, 0.01), "i8": run("i8", 8, 1, 0.36), "r8": run("r8", 8, 1, 0.35)}
        self.assertTrue(compare.evaluate_checks(case, ok)[0]["passed"])
        bad = {**ok, "r8": run("r8", 8, 1, 0.20)}
        res = compare.evaluate_checks(case, bad)[0]
        self.assertFalse(res["passed"])
        self.assertIn("i8", res["detail"])
        skipped = {**ok, "r8": run("r8", 8, 0, 0, status="failed")}
        self.assertIsNone(compare.evaluate_checks(case, skipped)[0]["passed"])
        self.assertIsNone(compare.evaluate_checks(case, {"i0": ok["i0"]})[0]["passed"])

    def test_before_after_table(self):
        base = {"a0": run("a0", 0, 1.20, 0.0), "a5": run("a5", 5, 1.0, 0.3)}
        after = {"a0": run("a0", 0, 1.05, 0.0), "a5": run("a5", 5, 1.0, 0.45)}
        after["a0"]["wall_y"] = "freestream"
        md = chr(10).join(compare.render_before_after(CASE, after, base))
        self.assertIn("До / після", md)
        row = next(r for r in md.splitlines() if r.startswith("| a0 "))
        self.assertIn("1.2000", row)
        self.assertIn("1.0500", row)
        self.assertIn("+20.0 %", row)  # похибка до
        self.assertIn("+5.0 %", row)   # похибка після
        self.assertEqual(compare.render_before_after(CASE, after, {}), [])


if __name__ == "__main__":
    unittest.main()
