#!/usr/bin/env python3
"""Порівняння результатів LBM (validation-runner) з еталонами та (опційно) OpenFOAM.

Вхід:
  cases/<case>.json            конфігурація кейсу: runs, references, checks, sources
  results/<case>.json          вихід `validation-runner run ...` (LBM, wgpu)
  results/openfoam/<run_id>/force_history.csv   (опційно) forceCoeffs з server/worker: step,cd,cl,cs

Вихід: report.md (за замовчуванням validation/report.md). Код виходу 1 з --strict, якщо
не пройшов хоч один «gate»-критерій. Лише стандартна бібліотека Python 3.9+.

Запуск:  python validation/compare.py [--cases sphere naca0012 ahmed] [--strict]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent


# --------------------------------------------------------------------------- IO
def load_json(path: Path):
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def load_openfoam(path: Path, tail: float = 0.2):
    """Середнє Cd/Cl/Cs за останню частку `tail` рядків force_history.csv. None, якщо файлу немає."""
    if not path.is_file():
        return None
    with path.open(encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    if not rows:
        return None
    n = max(1, int(math.ceil(len(rows) * tail)))
    part = rows[-n:]
    out = {"samples": len(rows), "last_step": float(part[-1]["step"])}
    for k in ("cd", "cl", "cs"):
        vals = [float(r[k]) for r in part if r.get(k) not in (None, "")]
        out[k] = sum(vals) / len(vals) if vals else math.nan
    return out


# ------------------------------------------------------------------------ maths
def rel_dev(value: float, ref: float) -> float:
    return (value - ref) / abs(ref) if ref else math.nan


def fit_slope(xs, ys):
    n = len(xs)
    if n < 2:
        return math.nan
    mx, my = sum(xs) / n, sum(ys) / n
    den = sum((x - mx) ** 2 for x in xs)
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den if den else math.nan


def fmt(v, d=4):
    if v is None or (isinstance(v, float) and not math.isfinite(v)):
        return "—"
    return f"{v:.{d}f}"


def pct(v):
    return "—" if v is None or not math.isfinite(v) else f"{v * 100:+.1f} %"


# ---------------------------------------------------------------------- evaluate
def evaluate_references(case, runs):
    rows = []
    for ref in case.get("references", []):
        run = runs.get(ref["run"])
        metric = ref["metric"]
        if run is None or run.get("status") != "ok":
            rows.append({**ref, "lbm": None, "dev": None, "passed": None, "state": "немає результату LBM" if run is None else "прогін не збігся"})
            continue
        lbm = run.get(metric)
        if "tol_abs" in ref:
            err = abs(lbm - ref["value"])
            ok = err <= ref["tol_abs"]
            dev = lbm - ref["value"]
        else:
            dev = rel_dev(lbm, ref["value"])
            ok = abs(dev) <= ref["tol_rel"]
        rows.append({**ref, "lbm": lbm, "dev": dev, "passed": ok, "state": "ok" if ok else "поза допуском"})
    return rows


def evaluate_checks(case, runs):
    out = []
    for chk in case.get("checks", []):
        kind = chk["check"]
        label = chk.get("label", kind)
        if kind == "pairs_close":
            # попарна близькість метрики для двох способів задання однієї задачі (напр. α: вектор входу ↔ поворот моделі)
            pairs, m = chk["pairs"], chk.get("metric", "cd")
            miss = [i for a, b in pairs for i in (a, b) if runs.get(i) is None or runs[i].get("status") != "ok"]
            if miss:
                out.append({"label": label, "gate": chk.get("gate", True), "passed": None, "detail": "пропущено: немає/не збігся " + ", ".join(miss)})
                continue
            diffs = [(a, abs(runs[a][m] - runs[b][m])) for a, b in pairs]
            worst = max(diffs, key=lambda t: t[1])
            out.append({"label": label, "gate": chk.get("gate", True), "passed": worst[1] < chk["tol_abs"],
                        "detail": f"max|Δ{m}| = {worst[1]:.4f} ({worst[0]}; ліміт {chk['tol_abs']})"})
            continue
        ids = chk.get("runs") or [chk["run"]]
        sel = [runs.get(i) for i in ids]
        if any(r is None for r in sel):
            out.append({"label": label, "gate": chk.get("gate", True), "passed": None, "detail": "немає результату LBM для: " + ", ".join(i for i, r in zip(ids, sel) if r is None)})
            continue
        if kind == "status_ok":
            bad = [r["id"] for r in sel if r.get("status") != "ok"]
            out.append({"label": label, "gate": chk.get("gate", True), "passed": not bad,
                        "detail": "усі прогони стабільні (без NaN/Diverged)" if not bad else "розбіглись: " + ", ".join(
                            f"{r['id']} ({(r.get('error') or {}).get('kind', '?')} @ крок ~{r.get('steps_done', '?')})" for r in sel if r["id"] in bad)})
            continue
        if any(r.get("status") != "ok" for r in sel):
            out.append({"label": label, "gate": chk.get("gate", True), "passed": None, "detail": "пропущено: прогін не збігся"})
            continue
        m = chk.get("metric", "cd")
        vals = [r[m] for r in sel]
        if kind == "abs_lt":
            worst = max(abs(v) for v in vals)
            out.append({"label": label, "gate": chk.get("gate", True), "passed": worst < chk["limit"], "detail": f"max|{m}| = {worst:.4f} (ліміт {chk['limit']})"})
        elif kind == "positive":
            out.append({"label": label, "gate": chk.get("gate", True), "passed": all(v > 0 for v in vals), "detail": f"min {m} = {min(vals):.4f}"})
        elif kind == "monotonic_increasing":
            tol = chk.get("tol", 0.0)
            ok = all(b >= a - tol for a, b in zip(vals, vals[1:]))
            out.append({"label": label, "gate": chk.get("gate", True), "passed": ok, "detail": f"{m}: " + ", ".join(f"{v:.3f}" for v in vals)})
        elif kind == "slope_range":
            slope = fit_slope([r["alpha_deg"] for r in sel], vals)
            ok = chk["min"] <= slope <= chk["max"]
            out.append({"label": label, "gate": chk.get("gate", True), "passed": ok, "detail": f"d{m}/dα = {slope:.4f} 1/° (допустимо {chk['min']}…{chk['max']})"})
        else:
            out.append({"label": label, "gate": False, "passed": None, "detail": f"невідомий тип перевірки {kind}"})
    return out


def render_before_after(case, runs, base_runs):
    """Таблиця «до/після» (baseline = результати до виправлення freestream) для прогонів з однаковим id."""
    refs = {}
    for r in case.get("references", []):
        refs[(r["run"], r["metric"])] = r
    rows = []
    for r in case["runs"]:
        a, b = base_runs.get(r["id"]), runs.get(r["id"])
        if a is None or b is None:
            continue
        def cell(x, k):
            return fmt(x.get(k)) if x.get("status") == "ok" else f"**{(x.get('error') or {}).get('kind', 'failed')}**"
        def err(x, k):
            ref = refs.get((r["id"], k))
            if not ref or x.get("status") != "ok":
                return "—"
            return f"{x[k] - ref['value']:+.3f}" if "tol_abs" in ref else pct(rel_dev(x[k], ref["value"]))
        has_ref = any((r["id"], k) in refs for k in ("cd", "cl"))
        rows.append(f"| {r['id']} | {a.get('wall_y', a.get('wall', '—'))}/{a.get('wall_z', a.get('wall', '—'))} → {b.get('wall_y', b.get('wall', '—'))}/{b.get('wall_z', b.get('wall', '—'))} "
                    f"| {cell(a, 'cd')} | {cell(b, 'cd')} | {cell(a, 'cl')} | {cell(b, 'cl')} "
                    f"| {(err(a, 'cd') if (r['id'], 'cd') in refs else err(a, 'cl')) if has_ref else '—'} "
                    f"| {(err(b, 'cd') if (r['id'], 'cd') in refs else err(b, 'cl')) if has_ref else '—'} |")
    if not rows:
        return []
    return ["### До / після виправлення freestream", "",
            "До = `results/baseline/<case>.json` (старий freestream з Діріхле u = U∞ на y/z, у кейсах нижче — free-slip); після = поточний прогін. "
            "Похибка — відносно еталона (Cd для сфери/Ahmed, абсолютна ΔCl для NACA).", "",
            "| Прогін | Стінки y/z (до → після) | Cd до | Cd після | Cl до | Cl після | Похибка до | Похибка після |",
            "|---|---|---|---|---|---|---|---|", *rows, ""]


def evaluate_openfoam(case, runs, of_dir: Path):
    rows = []
    for rid in [r["id"] for r in case["runs"]]:
        of = load_openfoam(of_dir / rid / "force_history.csv")
        lbm = runs.get(rid)
        rows.append({"run": rid, "of": of, "lbm": lbm if lbm and lbm.get("status") == "ok" else None})
    return rows


# ------------------------------------------------------------------------ report
def render_case(case, results_doc, of_dir: Path, base_doc=None):
    runs = {r["id"]: r for r in (results_doc or {}).get("runs", [])}
    cid = case["case"]
    md = [f"## {case['title']}", ""]
    if case.get("description"):
        md += [case["description"], ""]
    if results_doc is None:
        md += [f"> **LBM-результатів немає** (`results/{cid}.json`): кейс не запускався.", ""]
    else:
        md += [f"LBM: {results_doc.get('solver', '?')}, адаптер: {results_doc.get('adapter', '?')}.", ""]
        md += ["| Прогін | Re | α, ° | Сітка | L, комірок | τ | Блокування | Кроків | Cd | Cl | Cs | MLUPS | Статус |",
               "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
        for r in case["runs"]:
            x = runs.get(r["id"])
            if x is None:
                md.append(f"| {r['id']} | {r['re']} | {r.get('alpha_deg', 0)} | — | — | — | — | — | — | — | — | — | не запускалось |")
                continue
            g = "×".join(str(v) for v in x.get("grid", []))
            st = "ok" if x.get("status") == "ok" else f"**{(x.get('error') or {}).get('kind', 'failed')}** @ ~{x.get('steps_done', '?')}"
            md.append(f"| {x['id']} | {x['re']:g} | {x.get('alpha_deg', 0):g} | {g} | {x.get('length_cells', '—'):g} | {fmt(x.get('tau'), 4)} | {fmt((x.get('blockage') or 0) * 100, 1)} % | {x.get('steps_done', '—')} | {fmt(x.get('cd'))} | {fmt(x.get('cl'))} | {fmt(x.get('cs'))} | {fmt(x.get('mlups'), 0)} | {st} |")
        md.append("")

    refs = evaluate_references(case, runs)
    if refs:
        md += ["### LBM проти еталона", "",
               "| Прогін | Величина | Еталон | Джерело | LBM | Відхилення | Допуск | Gate | Результат |", "|---|---|---|---|---|---|---|---|---|"]
        for r in refs:
            tol = f"±{r['tol_abs']}" if "tol_abs" in r else f"±{r['tol_rel'] * 100:.0f} %"
            dev = fmt(r["dev"], 3) if "tol_abs" in r else pct(r["dev"])
            res = {True: "PASS", False: "FAIL", None: r["state"]}[r["passed"]]
            if r["passed"] is not None and not r.get("gate", False):
                res += " (інформативно)"
            md.append(f"| {r['run']} | {r['metric'].upper()} | {r['value']} | {r['source']} | {fmt(r['lbm'])} | {dev} | {tol} | {'так' if r.get('gate') else 'ні'} | {res} |")
        md.append("")
        notes = [f"- `{r['run']}` {r['metric']}: {r['note']}" for r in refs if r.get("note")]
        md += notes + ([""] if notes else [])

    if base_doc:
        md += render_before_after(case, runs, {r["id"]: r for r in base_doc.get("runs", [])})

    checks = evaluate_checks(case, runs)
    if checks:
        md += ["### Критерії прийняття (фізична узгодженість)", "", "| Критерій | Gate | Результат | Деталі |", "|---|---|---|---|"]
        for c in checks:
            res = {True: "PASS", False: "FAIL", None: "пропущено"}[c["passed"]]
            md.append(f"| {c['label']} | {'так' if c['gate'] else 'ні'} | {res} | {c['detail']} |")
        md.append("")

    ofrows = evaluate_openfoam(case, runs, of_dir)
    md += ["### LBM проти OpenFOAM (`simpleFoam`)", ""]
    if all(r["of"] is None for r in ofrows):
        md += [f"> **OpenFOAM не запускалось** (немає `results/openfoam/<run>/force_history.csv`; запустіть воркер/`server/scripts`). Порівняння не виконано, відхилення — не оцінювались.", ""]
    else:
        md += ["| Прогін | Величина | LBM | OpenFOAM | Відхилення LBM від OF |", "|---|---|---|---|---|"]
        for r in ofrows:
            if r["of"] is None:
                md.append(f"| {r['run']} | — | — | — | OpenFOAM не запускалось |")
                continue
            for k in ("cd", "cl", "cs"):
                lbm = r["lbm"][k] if r["lbm"] else None
                of = r["of"][k]
                if lbm is None:
                    md.append(f"| {r['run']} | {k.upper()} | — | {fmt(of)} | LBM не збігся |")
                else:
                    d = rel_dev(lbm, of) if abs(of) > 1e-3 else math.nan
                    ab = f" (Δ = {lbm - of:+.4f})" if not math.isfinite(d) else ""
                    md.append(f"| {r['run']} | {k.upper()} | {fmt(lbm)} | {fmt(of)} | {pct(d)}{ab} |")
        md.append("")
    gate_fail = [r for r in refs if r["passed"] is False and r.get("gate")] + [c for c in checks if c["passed"] is False and c["gate"]]
    return "\n".join(md), len(gate_fail)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cases", nargs="*", default=["sphere", "naca0012", "ahmed"])
    ap.add_argument("--cases-dir", type=Path, default=ROOT / "cases")
    ap.add_argument("--results-dir", type=Path, default=ROOT / "results")
    ap.add_argument("--out", type=Path, default=ROOT / "report.md")
    ap.add_argument("--strict", action="store_true", help="код виходу 1, якщо не пройшов gate-критерій")
    args = ap.parse_args(argv)

    parts, failures = [], 0
    for name in args.cases:
        case = load_json(args.cases_dir / f"{name}.json")
        rpath = args.results_dir / f"{name}.json"
        results = load_json(rpath) if rpath.is_file() else None
        bpath = args.results_dir / "baseline" / f"{name}.json"
        text, nfail = render_case(case, results, args.results_dir / "openfoam", load_json(bpath) if bpath.is_file() else None)
        parts.append(text)
        failures += nfail
    head = [
        "# Звіт валідації AeroTunnel",
        "",
        f"Згенеровано `validation/compare.py` ({datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}). "
        "Еталони, допуски та джерела — у `validation/README.md` і `validation/cases/*.json`.",
        "",
        f"**Gate-критеріїв не пройдено: {failures}.**",
        "",
    ]
    args.out.write_text("\n".join(head) + "\n" + "\n\n".join(parts) + "\n", encoding="utf-8")
    print(f"report -> {args.out} (gate fails: {failures})")
    return 1 if (args.strict and failures) else 0


if __name__ == "__main__":
    sys.exit(main())
