import { useEffect } from "react";
import { estimateMemory, formatBytes, sliceStrideFor } from "@aero-tunnel/domain";
import {
  Button,
  LabeledSlider,
  NumberField,
  Panel,
  Stat,
  ViewportCanvas,
  liveMetrics,
  useSimStore,
} from "@aero-tunnel/ui";

const fmt = (v: number | undefined, d: number): string => (v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(d));

const STATUS_LABEL: Record<string, string> = {
  idle: "Очікування",
  initializing: "Ініціалізація GPU…",
  ready: "Готово",
  running: "Розрахунок",
  paused: "Пауза",
  error: "Помилка",
  disposed: "Зупинено",
};

export function CaseEditor() {
  const s = useSimStore();
  const m = liveMetrics(s);
  const c = s.caseDef;
  const g = c.geometry;
  const running = s.status === "running";
  const busy = s.status === "initializing";
  const mem = estimateMemory({ nx: c.domain.nx, ny: c.domain.ny, sliceStride: sliceStrideFor(c.domain.nx) });
  const blocking = s.issues.filter((i) => i.severity === "error");

  useEffect(() => () => s.dispose(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const setDomain = (patch: Partial<typeof c.domain>) => s.setCase((x) => ({ ...x, domain: { ...x.domain, ...patch } }));
  const setDiameter = (d: number) =>
    s.setCase((x) => ({
      ...x,
      geometry: x.geometry.kind === "cylinder" ? { ...x.geometry, diameter: d } : x.geometry,
      reference: { length: d, area: d * x.domain.size_z },
    }));

  return (
    <div className="flex h-full">
      <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto border-r border-zinc-800 bg-[#25262a] p-3">
        <h1 className="text-lg font-semibold">AeroTunnel · Редактор кейсу</h1>

        {!s.webgpuAvailable && (
          <div role="alert" className="rounded border border-amber-600 bg-amber-950/60 p-2 text-sm text-amber-200">
            WebGPU недоступний у цьому браузері. Потрібен Chrome/Edge 113+ (або десктопна версія).
          </div>
        )}
        {s.error && (
          <div role="alert" className="rounded border border-red-600 bg-red-950/60 p-2 text-sm text-red-200">
            <b>{s.error.kind}:</b> {s.error.message}
          </div>
        )}

        <Panel title="Керування">
          <div className="flex gap-2">
            <Button variant="primary" disabled={running || busy || blocking.length > 0} onClick={() => void s.start()}>
              Запуск
            </Button>
            <Button disabled={!running} onClick={() => s.pause()}>Пауза</Button>
            <Button disabled={busy} onClick={() => void s.reset()}>Скинути</Button>
          </div>
          <div className="text-xs text-zinc-400">
            Стан: <span className="text-zinc-100">{STATUS_LABEL[s.status] ?? s.status}</span>
            {s.needsInit && s.status !== "idle" ? " · параметри змінено, потрібен перезапуск ядра (Скинути)" : ""}
          </div>
        </Panel>

        <Panel title="Потік">
          <LabeledSlider
            label="U, м/с"
            value={c.flow.inlet_velocity}
            min={0.005}
            max={Math.max(0.01, m.velocityMax)}
            step={0.001}
            onChange={s.setInletVelocity}
            display={`${c.flow.inlet_velocity.toFixed(3)} м/с`}
          />
          <Stat label="Re" value={fmt(m.re, 1)} />
          <Stat label="Ma (решітка)" value={fmt(m.ma, 3)} />
          <Stat label="τ" value={fmt(m.tau, 4)} />
        </Panel>

        <Panel title="Геометрія і домен">
          {g.kind === "cylinder" && (
            <NumberField label="Діаметр" unit="м" step={0.005} min={0.001} value={g.diameter} onChange={setDiameter} />
          )}
          <NumberField label="Розмір X" unit="м" step={0.1} min={0.01} value={c.domain.size_x} onChange={(v) => setDomain({ size_x: v })} />
          <NumberField label="Розмір Y" unit="м" step={0.1} min={0.01} value={c.domain.size_y} onChange={(v) => setDomain({ size_y: v })} />
          <NumberField label="nx" integer min={4} value={c.domain.nx} onChange={(v) => setDomain({ nx: v })} />
          <NumberField label="ny" integer min={3} value={c.domain.ny} onChange={(v) => setDomain({ ny: v })} />
          <div className="text-xs text-zinc-500">
            Сітка {c.domain.nx}×{c.domain.ny} · ≈ {formatBytes(mem.totalBytes)} GPU
          </div>
        </Panel>

        <Panel title="Результати">
          <Stat label="step" value={s.scalars ? String(s.scalars.step) : "—"} />
          <Stat label="MLUPS" value={fmt(s.scalars?.mlups, 1)} />
          <Stat label="Cd" value={fmt(s.scalars?.cd, 4)} />
          <Stat label="Cl" value={fmt(s.scalars?.cl, 4)} />
        </Panel>

        {s.issues.length > 0 && (
          <Panel title="Перевірки">
            <ul className="flex flex-col gap-1 text-xs">
              {s.issues.map((i, k) => (
                <li key={k} className={i.severity === "error" ? "text-red-300" : "text-amber-300"}>
                  {i.severity === "error" ? "✕" : "!"} {i.message}
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </aside>
      <main className="min-w-0 flex-1">
        <ViewportCanvas />
      </main>
    </div>
  );
}
