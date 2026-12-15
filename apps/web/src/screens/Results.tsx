import { useEffect, useMemo, useRef, useState } from "react";
import { caseReynolds, caseToSolverPlan, cdDifferencePercent, convergenceStatus } from "@aero-tunnel/domain";
import { fetchServerSlice } from "@aero-tunnel/api-client";
import { defaultFieldScale, type FieldKind, type WindTunnelViewport } from "@aero-tunnel/render";
import { sliceToFloat32 } from "@aero-tunnel/solver-backend";
import type { CaseCreate } from "@aero-tunnel/api-client/types";
import {
  AccuracyBadge, Button, CameraSync, ColorBar, ResultViewport, cx, downloadBlob, forceHistoryCsv, modelSpecFor, sliceVtk,
  fieldScaleFor, useServerStore, useSimStore, type AccuracyKind, type ForceSample, type RunView, type ServerRun, type LocalRun,
} from "@aero-tunnel/ui";

interface Row {
  id: string;
  label: string;
  kind: AccuracyKind;
  caseDef: CaseCreate;
  cd: number | null;
  cl: number | null;
  cs: number | null;
  step: number;
  re: number;
  cells: number;
  history: ForceSample[];
  local?: LocalRun;
  server?: ServerRun;
}

const f4 = (v: number | null): string => (v === null || !Number.isFinite(v) ? "—" : v.toFixed(4));

function fieldOf(name: string): FieldKind {
  const n = name.toLowerCase();
  return n.includes("cp") || n === "p" ? "cp" : n.includes("vort") ? "vorticity" : "speed";
}

/** Вигляд прогону для в'юпорта + поле зрізу (для легенди). */
function useRunView(row: Row | null): { view: RunView | null; field: FieldKind } {
  const [serverView, setServerView] = useState<{ view: RunView; field: FieldKind } | null>(null);
  const local = useMemo<RunView | null>(() => {
    const r = row?.local;
    if (!r) return null;
    const d = r.caseDef.domain;
    const sl = r.slice;
    return {
      dims: { nx: d.nx, ny: d.ny, nz: d.nz },
      model: modelSpecFor(r.plan.obstacle, r.model),
      flow: { alphaDeg: r.caseDef.flow.angle_of_attack_deg ?? 0, betaDeg: r.caseDef.flow.sideslip_deg ?? 0 },
      slice: sl ? {
        axis: sl.axis, index: sl.index, width: sl.width, height: sl.height, data: sliceToFloat32(sl),
        scale: fieldScaleFor(sl.field, r.plan.config.charLengthCells, r.uLat),
      } : null,
    };
  }, [row?.local]);

  const srv = row?.server;
  useEffect(() => {
    if (!srv?.result) return;
    let cancelled = false;
    const d = srv.caseDef.domain;
    const dx = d.size_x / d.nx;
    const art = srv.result.artifacts;
    const plan = caseToSolverPlan(srv.caseDef);
    const base: RunView = {
      dims: { nx: d.nx, ny: d.ny, nz: d.nz },
      model: srv.caseDef.geometry.kind === "mesh" ? null : modelSpecFor(plan.obstacle, null),
      flow: { alphaDeg: srv.caseDef.flow.angle_of_attack_deg ?? 0, betaDeg: srv.caseDef.flow.sideslip_deg ?? 0 },
      slice: null,
      cpSurface: art?.surface_cp_url ? { url: art.surface_cp_url, unitScale: 1 / dx } : null,
    };
    const link = art?.slices?.[0];
    void (link ? fetchServerSlice(link) : Promise.resolve(null)).then((s) => {
      if (cancelled) return;
      if (!s) {
        setServerView({ view: base, field: "speed" });
        return;
      }
      const axis = s.header.axis === "x" ? "yz" : s.header.axis === "y" ? "xz" : "xy";
      const field = fieldOf(s.header.field);
      const sc = defaultFieldScale(field, 1);
      const U = srv.caseDef.flow.inlet_velocity;
      // Індекс комірки, що містить площину (центр комірки i — (i + 0.5)·dx), у межах домену.
      const n = axis === "yz" ? d.nx : axis === "xz" ? d.ny : d.nz;
      const index = Math.min(Math.max(Math.floor(s.header.position / dx), 0), n - 1);
      setServerView({
        field,
        view: {
          ...base,
          slice: {
            axis, index, width: s.header.shape[1], height: s.header.shape[0], data: s.data,
            scale: { ...sc, scale: field === "speed" ? 1 / U : 1 },
          },
        },
      });
    }).catch(() => !cancelled && setServerView({ view: base, field: "speed" }));
    return () => { cancelled = true; };
  }, [srv]);
  if (row?.local) return { view: local, field: row.local.slice?.field ?? "speed" };
  if (row?.server && serverView) return serverView;
  return { view: null, field: "speed" };
}

function Pane({ row, sync, label, onReady }: { row: Row | null; sync: CameraSync; label: string; onReady: (v: WindTunnelViewport | null) => void }) {
  const { view, field } = useRunView(row);
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-line" data-testid={`pane-${label}`}>
      {view ? <ResultViewport view={view} sync={sync} onReady={onReady} testId={`result-viewport-${label}`} /> : (
        <div className="flex h-full items-center justify-center text-sm text-muted">Оберіть прогін {label}</div>
      )}
      {row && (
        <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-2 text-xs">
          <span className="rounded bg-panel/90 px-2 py-0.5 font-medium">{label}: {row.label}</span>
          <AccuracyBadge kind={row.kind} />
        </div>
      )}
      {row && <ColorBar field={field} charLengthCells={row.local?.plan.config.charLengthCells ?? 1} />}
    </div>
  );
}

export function ResultsScreen() {
  const local = useSimStore((s) => s.runs);
  const removeRun = useSimStore((s) => s.removeRun);
  const serverRuns = useServerStore((s) => s.runs);
  const [aId, setA] = useState<string | null>(null);
  const [bId, setB] = useState<string | null>(null);
  const sync = useMemo(() => new CameraSync(), []);
  const vps = useRef<{ A: WindTunnelViewport | null; B: WindTunnelViewport | null }>({ A: null, B: null });

  const rows = useMemo<Row[]>(() => [
    ...local.map<Row>((r) => ({
      id: r.id, label: r.label, kind: r.backend === "tauri" ? "tauri" : "wasm", caseDef: r.caseDef,
      cd: r.scalars?.cd ?? null, cl: r.scalars?.cl ?? null, cs: r.scalars?.cs ?? null, step: r.scalars?.step ?? 0,
      re: r.plan.mapping.reEffective, cells: r.plan.memory.cells, history: r.history, local: r,
    })),
    ...serverRuns.filter((r) => r.status === "done").map<Row>((r) => ({
      id: r.id, label: r.name, kind: "server", caseDef: r.caseDef, cd: r.result?.cd ?? null, cl: r.result?.cl ?? null, cs: null,
      step: r.result?.step ?? r.step, re: caseReynolds(r.caseDef),
      cells: r.caseDef.domain.nx * r.caseDef.domain.ny * r.caseDef.domain.nz, history: r.forces.map((x) => ({ ...x, cs: 0 })), server: r,
    })),
  ], [local, serverRuns]);

  const a = rows.find((r) => r.id === aId) ?? null;
  const b = rows.find((r) => r.id === bId) ?? null;
  const diff = a && b && a.cd !== null && b.cd !== null ? cdDifferencePercent(a.cd, b.cd) : null;

  const exportCsv = (r: Row) => downloadBlob(`${r.label}.csv`, new Blob([forceHistoryCsv(r.history)], { type: "text/csv" }));
  const exportVtk = (r: Row) => {
    if (r.local?.slice) downloadBlob(`${r.label}.vtk`, new Blob([sliceVtk(r.local.slice, r.local.plan.dx)], { type: "text/plain" }));
    else if (r.server?.result?.artifacts?.vtk_url) window.open(r.server.result.artifacts.vtk_url, "_blank");
  };
  const exportPng = async (k: "A" | "B") => {
    const v = vps.current[k];
    const r = k === "A" ? a : b;
    if (v && r) downloadBlob(`${r.label}-${k}.png`, await v.screenshot());
  };

  return (
    <div className="flex h-full flex-col gap-3 p-4" data-testid="results-screen">
      <div className="overflow-x-auto rounded-lg border border-line bg-panel">
        <table className="w-full text-sm" data-testid="runs-table">
          <thead className="text-left text-xs uppercase text-muted">
            <tr>
              <th className="p-2">A</th><th className="p-2">B</th><th className="p-2">Прогін</th><th className="p-2">Джерело</th>
              <th className="p-2 text-right" title="Локальні прогони — ефективне (решіткове) Re; серверні — фізичне Re кейсу">Re</th><th className="p-2 text-right">Комірок</th><th className="p-2 text-right">Кроків</th>
              <th className="p-2 text-right">Cd</th><th className="p-2 text-right">Cl</th><th className="p-2 text-right">Cs</th><th className="p-2">Збіжність</th><th className="p-2">Експорт</th>
            </tr>
          </thead>
          <tbody className="tabular">
            {rows.length === 0 && <tr><td colSpan={12} className="p-4 text-center text-muted">Немає прогонів: у редакторі натисніть «Зберегти прогін» (або дочекайтесь кінця розрахунку), чи запустіть серверну задачу.</td></tr>}
            {rows.map((r) => {
              const conv = convergenceStatus(r.history);
              return (
                <tr key={r.id} data-testid={`run-row-${r.id}`} className={cx("border-t border-line", (r.id === aId || r.id === bId) && "bg-raise")}>
                  <td className="p-2"><input type="radio" name="runA" aria-label="A" checked={r.id === aId} onChange={() => setA(r.id)} /></td>
                  <td className="p-2"><input type="radio" name="runB" aria-label="B" checked={r.id === bId} onChange={() => setB(r.id)} /></td>
                  <td className="p-2">{r.label}</td>
                  <td className="p-2"><AccuracyBadge kind={r.kind} /></td>
                  <td className="p-2 text-right">{r.re.toFixed(0)}</td>
                  <td className="p-2 text-right">{r.cells.toLocaleString("en-US")}</td>
                  <td className="p-2 text-right">{r.step}</td>
                  <td className="p-2 text-right">{f4(r.cd)}</td>
                  <td className="p-2 text-right">{f4(r.cl)}</td>
                  <td className="p-2 text-right">{f4(r.cs)}</td>
                  <td className="p-2">{conv.cdVariation === null ? "—" : conv.converged ? "так" : "ні"}</td>
                  <td className="flex gap-1 p-2">
                    <Button variant="ghost" onClick={() => exportCsv(r)}>CSV</Button>
                    <Button
                      variant="ghost"
                      disabled={!(r.local?.slice || r.server?.result?.artifacts?.vtk_url)}
                      title={r.local && !r.local.slice ? "Немає зрізу: збережіть прогін, коли видно площину зрізу" : undefined}
                      onClick={() => exportVtk(r)}
                    >
                      VTK
                    </Button>
                    {r.local && <Button variant="ghost" onClick={() => removeRun(r.id)}>✕</Button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-4 text-sm">
        <span>Δ Cd (B відносно A):</span>
        <span data-testid="cd-diff" className="tabular font-mono text-base">{diff === null ? "—" : `${diff >= 0 ? "+" : ""}${diff.toFixed(2)} %`}</span>
        <span className="ml-auto flex gap-2">
          <Button data-testid="export-png-a" disabled={!a} onClick={() => void exportPng("A")}>PNG (A)</Button>
          <Button data-testid="export-png-b" disabled={!b} onClick={() => void exportPng("B")}>PNG (B)</Button>
        </span>
      </div>
      <div className="flex min-h-0 flex-1 gap-3">
        <Pane row={a} sync={sync} label="A" onReady={(v) => (vps.current.A = v)} />
        <Pane row={b} sync={sync} label="B" onReady={(v) => (vps.current.B = v)} />
      </div>
    </div>
  );
}
