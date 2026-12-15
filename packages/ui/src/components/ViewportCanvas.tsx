import { useEffect, useMemo, useRef, useState } from "react";
import {
  WindTunnelViewport, displayPlacement,
  type ModelSpec,
} from "@aero-tunnel/render";
import { sliceNormalSize, sliceToFloat32, type SliceAxis, type SliceField } from "@aero-tunnel/solver-backend";
import { LBM_MAX_ANGLE_DEG, type ObstaclePlan } from "@aero-tunnel/domain";
import { fieldScaleFor, liveMetrics, useSimStore, type LocalModel } from "../store";
import { useThemeStore } from "../theme";
import { registerPrimaryViewport, useViewStore } from "../viewRegistry";
import { ColorBar } from "./ColorBar";
import { TrtWarning } from "./TrtWarning";
import { Segmented } from "./primitives";

const FIELDS: { value: SliceField; label: string }[] = [
  { value: "speed", label: "|u|" },
  { value: "ux", label: "uₓ" },
  { value: "uy", label: "u_y" },
  { value: "uz", label: "u_z" },
  { value: "cp", label: "Cp" },
  { value: "vorticityN", label: "ω (знак)" },
  { value: "vorticity", label: "|ω|" },
];

const primSpecs = new Map<string, ModelSpec>();
const meshSpecs = new WeakMap<object, Map<string, ModelSpec>>();

/**
 * Перешкода плану (комірки) -> модель для в'юпорта. Спеки мемоізуються за значенням (zUp, lengthCells, center)
 * та ідентичністю геометрії: новий об'єкт `planPreview.obstacle` при зміні U не дає нового спека, тож
 * в'юпорт не перебудовує/не завантажує меш повторно. Меш — спільна одинична геометрія + трансформація.
 */
export function modelSpecFor(obstacle: ObstaclePlan, model: Pick<LocalModel, "display"> | null): ModelSpec | null {
  if (obstacle.kind === "sphere" || obstacle.kind === "cylinder") {
    const key = JSON.stringify(obstacle);
    let spec = primSpecs.get(key);
    if (!spec) {
      spec = obstacle;
      if (primSpecs.size > 16) primSpecs.clear();
      primSpecs.set(key, spec);
    }
    return spec;
  }
  if (!model) return null;
  const key = `${obstacle.zUp ? 1 : 0}|${obstacle.lengthCells}|${obstacle.center.join(",")}`;
  let byKey = meshSpecs.get(model.display);
  if (!byKey) meshSpecs.set(model.display, (byKey = new Map()));
  let spec = byKey.get(key);
  if (!spec) {
    const { scale, position } = displayPlacement(model.display, { lengthCells: obstacle.lengthCells, center: obstacle.center });
    spec = { kind: "mesh", geometry: model.display.geometry, scale, position, shared: true };
    if (byKey.size > 16) byKey.clear();
    byKey.set(key, spec);
  }
  return spec;
}

export function useModelSpec(): ModelSpec | null {
  const obstacle = useSimStore((s) => s.planPreview.obstacle);
  const model = useSimStore((s) => s.model);
  return useMemo(() => modelSpecFor(obstacle, model), [obstacle, model]);
}

export function ViewportCanvas() {
  const ref = useRef<HTMLDivElement>(null);
  const vp = useRef<WindTunnelViewport | null>(null);
  const [frameKey, setFrameKey] = useState("");

  const domain = useSimStore((s) => s.caseDef.domain);
  const flow = useSimStore((s) => s.caseDef.flow);
  const sliceReq = useSimStore((s) => s.sliceReq);
  const sliceVisible = useSimStore((s) => s.sliceVisible);
  const lifetime = useSimStore((s) => s.planPreview.config.particleLifetimeSteps);
  const charL = useSimStore((s) => s.planPreview.config.charLengthCells);
  const theme = useThemeStore((s) => s.theme);
  const view = useViewStore((s) => s.view);
  const modelSpec = useModelSpec();

  useEffect(() => {
    const v = new WindTunnelViewport(ref.current!, { theme: useThemeStore.getState().theme, maxAngleDeg: LBM_MAX_ANGLE_DEG });
    vp.current = v;
    registerPrimaryViewport(v);
    const st = useSimStore.getState();
    const offSlice = st.subscribeSlice((f) => {
      const cur = useSimStore.getState().sliceReq;
      if (f.axis !== cur.axis || f.field !== cur.field) return; // застарілий кадр після зміни запиту
      const s = useSimStore.getState();
      const L = (s.plan ?? s.planPreview).config.charLengthCells;
      v.setColorScale(fieldScaleFor(f.field, L, liveMetrics(s).uLat));
      v.setSliceField(f.width, f.height, sliceToFloat32(f));
      setFrameKey(`${f.axis}|${f.field}`);
    });
    const offPart = st.subscribeParticles((p) => v.setParticles(p.count > 0 ? p.data : null, p.count));
    const offIdx = v.onSliceIndexChange((index) => useSimStore.getState().setSliceReq({ index }));
    const offAngles = v.onFlowAnglesChange((a, b) => useSimStore.getState().setAngles(a, b));
    return () => {
      offSlice();
      offPart();
      offIdx();
      offAngles();
      registerPrimaryViewport(null);
      v.dispose();
      vp.current = null;
    };
  }, []);

  useEffect(() => vp.current?.setTunnel({ nx: domain.nx, ny: domain.ny, nz: domain.nz }), [domain.nx, domain.ny, domain.nz]);
  useEffect(() => vp.current?.setModel(modelSpec), [modelSpec, domain.nx, domain.ny, domain.nz]);
  useEffect(() => vp.current?.setFlow(flow.angle_of_attack_deg ?? 0, flow.sideslip_deg ?? 0), [flow.angle_of_attack_deg, flow.sideslip_deg, modelSpec]);
  useEffect(() => vp.current?.setSlice(sliceReq.axis, sliceReq.index), [sliceReq.axis, sliceReq.index, domain.nx, domain.ny, domain.nz]);
  const hasField = frameKey === `${sliceReq.axis}|${sliceReq.field}`;
  useEffect(() => vp.current?.setSliceVisible(sliceVisible && hasField), [sliceVisible, hasField]);
  useEffect(() => vp.current?.setParticleLifetime(lifetime), [lifetime]);
  useEffect(() => vp.current?.setTheme(theme), [theme]);
  useEffect(() => {
    if (view) vp.current?.setCameraView(view.n);
  }, [view]);

  return (
    <div className="relative h-full w-full" style={{ background: theme === "dark" ? "#1E1F22" : "#F2F3F5" }} data-testid="viewport">
      <div ref={ref} className="absolute inset-0" />
      <ColorBar field={sliceReq.field} charLengthCells={charL} />
      <ViewportToolbar />
      <StatsOverlay />
      <TrtWarning className="absolute bottom-3 right-3" />
    </div>
  );
}

function ViewportToolbar() {
  const sliceReq = useSimStore((s) => s.sliceReq);
  const sliceVisible = useSimStore((s) => s.sliceVisible);
  const particles = useSimStore((s) => s.particlesEnabled);
  const reduced = useSimStore((s) => s.reducedMotion);
  const domain = useSimStore((s) => s.caseDef.domain);
  const setSliceReq = useSimStore((s) => s.setSliceReq);
  const requestView = useViewStore((s) => s.requestView);
  const max = sliceNormalSize(sliceReq.axis, domain) - 1;
  return (
    <div data-hide-in-presentation className="absolute right-3 top-3 flex flex-col items-end gap-2 rounded-lg border border-line bg-panel/90 p-2 text-xs text-fg backdrop-blur">
      <div className="flex items-center gap-2">
        <span className="text-muted">Зріз</span>
        <Segmented<SliceAxis>
          testId="slice-axis"
          label="Площина зрізу"
          value={sliceReq.axis}
          onChange={(axis) => setSliceReq({ axis })}
          options={[{ value: "xy", label: "XY" }, { value: "xz", label: "XZ" }, { value: "yz", label: "YZ" }]}
        />
        <label className="flex items-center gap-1">
          <input type="checkbox" data-testid="slice-visible" checked={sliceVisible} onChange={(e) => useSimStore.getState().setSliceVisible(e.target.checked)} />
          площина
        </label>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted">Поле</span>
        <select
          data-testid="slice-field"
          value={sliceReq.field}
          onChange={(e) => setSliceReq({ field: e.target.value as SliceField })}
          className="rounded border border-line bg-raise px-1.5 py-1 text-fg"
        >
          {FIELDS.map((f) => (
            <option key={f.value} value={f.value}>{f.label}</option>
          ))}
        </select>
        <input
          data-testid="slice-index"
          aria-label="Індекс зрізу"
          type="range"
          min={0}
          max={Math.max(0, max)}
          value={sliceReq.index}
          onChange={(e) => setSliceReq({ index: Number(e.target.value) })}
          className="w-28"
        />
        <span className="tabular w-10 text-right font-mono" data-testid="slice-index-value">{sliceReq.index}</span>
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1" title={reduced ? "Системне налаштування «зменшити рух»: трасери вимкнено за замовчуванням" : "Трасери"}>
          <input type="checkbox" data-testid="particles-toggle" checked={particles} onChange={(e) => useSimStore.getState().setParticlesEnabled(e.target.checked)} />
          частинки
        </label>
        <span className="mx-1 text-muted">Ракурс</span>
        {([1, 2, 3, 4] as const).map((n) => (
          <button
            key={n}
            type="button"
            data-testid={`view-${n}`}
            title={["Ізометрія", "Збоку (x–y)", "Зверху (x–z)", "Спереду"][n - 1]}
            onClick={() => requestView(n)}
            className="rounded border border-line bg-raise px-2 py-0.5 hover:brightness-110"
          >
            {n}
          </button>
        ))}
      </div>
    </div>
  );
}

const f = (v: number | undefined, d: number): string => (v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(d));

/** Лічильники реального часу (tabular-nums). */
export function StatsOverlay() {
  const sc = useSimStore((s) => s.scalars);
  return (
    <div className="pres-text pointer-events-none absolute left-3 top-3 grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 rounded-lg border border-line bg-panel/90 px-3 py-2 text-xs text-fg backdrop-blur" style={{ fontVariantNumeric: "tabular-nums" }}>
      <span className="text-muted">крок</span><span className="text-right font-mono" data-testid="stat-step">{sc ? String(sc.step) : "—"}</span>
      <span className="text-muted">MLUPS</span><span className="text-right font-mono" data-testid="stat-mlups">{f(sc?.mlups, 1)}</span>
      <span className="text-muted">Cd</span><span className="text-right font-mono" data-testid="stat-cd">{f(sc?.cd, 4)}</span>
      <span className="text-muted">Cl</span><span className="text-right font-mono" data-testid="stat-cl">{f(sc?.cl, 4)}</span>
      <span className="text-muted">Cs</span><span className="text-right font-mono" data-testid="stat-cs">{f(sc?.cs, 4)}</span>
    </div>
  );
}
