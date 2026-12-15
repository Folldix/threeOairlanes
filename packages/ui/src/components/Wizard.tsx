import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  EXAMPLES, GRID_PRESETS, withSolver, buildDesktopDeepLink, evaluatePresets, formatBytes, caseExtents, meshInfoFromGeometry,
  type ExampleId, type Issue, type GridPresetId,
} from "@aero-tunnel/domain";
import { liveMetrics, useSimStore, type SimState } from "../store";
import { Alert, Button, LabeledSlider, NumberField, Stat, cx } from "./primitives";

const STEPS = [
  { n: 1, label: "Модель" },
  { n: 2, label: "Труба" },
  { n: 3, label: "Потік" },
  { n: 4, label: "Сітка" },
  { n: 5, label: "Запуск" },
] as const;

const fmt = (v: number | undefined, d: number): string => (v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(d));
const kindLimit = (k: "wasm" | "tauri" | undefined): string => (k === "tauri" ? "відеопам'яті" : "браузера");
const group = (n: number): string => n.toLocaleString("en-US").replace(/,/g, " ");

export function IssueList({ issues }: { issues: Issue[] }) {
  if (issues.length === 0) return null;
  const mark = { error: "✕", warning: "!", info: "i" } as const;
  const tone = { error: "text-danger", warning: "text-warn", info: "text-info" } as const;
  return (
    <ul data-testid="issue-list" className="flex flex-col gap-1 text-xs">
      {issues.map((i, k) => (
        <li key={k} data-severity={i.severity} className={tone[i.severity]}>
          {mark[i.severity]} {i.message}
        </li>
      ))}
    </ul>
  );
}

/** Підказка «Відкрити в десктопі» (deep link `aerotunnel://open?case=...`). */
export function DesktopHint({ reason }: { reason: string }) {
  const caseDef = useSimStore((s) => s.caseDef);
  const hasMesh = useSimStore((s) => s.caseDef.geometry.kind === "mesh");
  return (
    <div data-testid="desktop-hint" className="flex flex-col gap-1 rounded border border-sky-500/50 bg-sky-500/10 p-2 text-xs text-info">
      <span>{reason}</span>
      <a data-testid="desktop-deeplink" href={buildDesktopDeepLink(caseDef)} className="font-medium underline">
        Відкрити в десктопі
      </a>
      {hasMesh && <span className="text-muted">Файл моделі не передається у посиланні — відкрийте його в десктопі вручну.</span>}
      <a href="#/desktop" className="underline">Завантажити десктопну версію</a>
    </div>
  );
}

function StepModel() {
  const caseDef = useSimStore((s) => s.caseDef);
  const model = useSimStore((s) => s.model);
  const busy = useSimStore((s) => s.geometryBusy);
  const loadExample = useSimStore((s) => s.loadExample);
  const loadModelFile = useSimStore((s) => s.loadModelFile);
  const setModelLength = useSimStore((s) => s.setModelLength);
  const setModelZUp = useSimStore((s) => s.setModelZUp);
  const setCase = useSimStore((s) => s.setCase);
  const input = useRef<HTMLInputElement>(null);
  const g = caseDef.geometry;
  const info = model ? meshInfoFromGeometry(model.info, model.lengthM).info : null;

  const setDiameter = (d: number) =>
    setCase((c) => {
      if (c.geometry.kind === "mesh" || !(d > 0)) return c;
      const span = c.geometry.kind === "cylinder" ? (c.geometry.length ?? c.geometry.diameter) : d;
      const area = c.geometry.kind === "sphere" ? (Math.PI * d * d) / 4 : d * span;
      return { ...c, geometry: { ...c.geometry, diameter: d }, reference: { length: d, area } };
    });

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2">
        {EXAMPLES.map((e) => (
          <button
            key={e.id}
            type="button"
            data-testid={`example-${e.id}`}
            disabled={busy}
            onClick={() => void loadExample(e.id as ExampleId)}
            className="rounded-md border border-line bg-raise px-2 py-1.5 text-left text-xs hover:brightness-110 disabled:opacity-50"
          >
            <div className="font-medium text-fg">{e.title}</div>
            <div className="text-muted">Re {e.re}</div>
          </button>
        ))}
      </div>
      <div className="flex flex-col gap-1">
        <input
          ref={input}
          data-testid="model-file-input"
          type="file"
          accept=".stl,.obj,.glb"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void f.arrayBuffer().then((b) => loadModelFile(f.name, b));
          }}
        />
        <Button data-testid="model-upload-button" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? "Обробка моделі…" : "Завантажити STL / OBJ / GLB"}
        </Button>
        <span className="text-xs text-muted">Парсинг і вокселізація — у WASM-воркері, UI не блокується.</span>
      </div>
      <div data-testid="model-summary" className="flex flex-col gap-1.5 rounded border border-line p-2">
        <div className="text-sm font-medium text-fg">{caseDef.name}</div>
        {g.kind !== "mesh" && (
          <>
            <NumberField testId="model-diameter" label="Діаметр" unit="м" step={0.005} min={0.001} value={g.diameter} onChange={setDiameter} />
            {g.kind === "cylinder" && (
              <div className="text-xs text-muted">Квазі-2D: циліндр на всю ширину труби (вільне ковзання на стінках).</div>
            )}
          </>
        )}
        {g.kind === "mesh" && model && info && (
          <>
            <NumberField testId="model-length" label="Довжина вздовж потоку" unit="м" step={0.01} min={0.001} value={model.lengthM} onChange={(v) => void setModelLength(v)} />
            <label className="flex items-center justify-between text-xs text-muted">
              <span>Z-up (CAD)</span>
              <input type="checkbox" data-testid="model-zup" checked={model.zUp} onChange={(e) => void setModelZUp(e.target.checked)} />
            </label>
            <Stat label="Трикутників" value={group(model.info.triangles)} testId="model-triangles" />
            <Stat label="Габарити X×Y×Z" value={info.sizeM.map((v) => (v * 100).toFixed(1)).join("×")} unit="см" />
            <Stat label="Фронтальна площа A" value={(info.frontalAreaM2 * 1e4).toFixed(1)} unit="см²" />
            <Stat label="Замкнена" value={model.info.closed ? "так" : `ні (${model.info.openEdges} відкр. ребер)`} testId="model-closed" />
          </>
        )}
        <Stat label="L (опорна довжина)" value={fmt(caseDef.reference.length * 100, 2)} unit="см" />
        <Stat label="A (опорна площа)" value={fmt(caseDef.reference.area * 1e4, 2)} unit="см²" />
      </div>
    </div>
  );
}

function StepTunnel() {
  const tunnel = useSimStore((s) => s.tunnel);
  const d = useSimStore((s) => s.caseDef.domain);
  const setTunnel = useSimStore((s) => s.setTunnel);
  return (
    <div className="flex flex-col gap-2">
      <NumberField testId="tunnel-upstream" label="До моделі" unit="L" step={0.5} min={1} max={10} value={tunnel.upstream} onChange={(v) => setTunnel({ upstream: v })} />
      <NumberField testId="tunnel-downstream" label="За моделлю" unit="L" step={0.5} min={2} max={20} value={tunnel.downstream} onChange={(v) => setTunnel({ downstream: v })} />
      <NumberField testId="tunnel-lateral" label="Поперечний множник" unit="×" step={0.5} min={2} max={10} value={tunnel.lateral} onChange={(v) => setTunnel({ lateral: v })} />
      <Stat label="Розміри X×Y×Z" value={[d.size_x, d.size_y, d.size_z].map((v) => v.toFixed(3)).join("×")} unit="м" />
      <div className="text-xs text-muted">
        Стінки труби — «вільне ковзання» (або «дальнє поле» для α, β ≠ 0). Блокування &gt; 10 % спотворює результат.
      </div>
    </div>
  );
}

function StepFlow() {
  const caseDef = useSimStore((s) => s.caseDef);
  const live = useSimStore(useShallow((s) => liveMetrics(s)));
  const setU = useSimStore((s) => s.setInletVelocity);
  const setAngles = useSimStore((s) => s.setAngles);
  const setCase = useSimStore((s) => s.setCase);
  const a = caseDef.flow.angle_of_attack_deg ?? 0;
  const b = caseDef.flow.sideslip_deg ?? 0;
  const mismatch = Math.abs(live.reEffective - live.re) / Math.max(live.re, 1e-9) > 0.02;
  return (
    <div className="flex flex-col gap-2">
      <LabeledSlider
        testId="velocity-slider"
        label="U, м/с"
        value={caseDef.flow.inlet_velocity}
        min={Math.max(0.001, live.velocityMax / 400)}
        max={Math.max(0.01, live.velocityMax)}
        step={Math.max(0.0005, live.velocityMax / 800)}
        onChange={setU}
        display={`${caseDef.flow.inlet_velocity.toFixed(3)} м/с`}
      />
      <Stat label="Re (фізичне)" value={fmt(live.re, 0)} testId="stat-re" />
      <Stat label="Re (ефективне, решітка)" value={fmt(live.reEffective, 0)} testId="stat-re-eff" />
      <Stat label="Ma (решітка)" value={fmt(live.ma, 3)} />
      <Stat label="τ" value={fmt(live.tau, 4)} />
      {mismatch && (
        <Alert kind="warning" testId="re-mismatch-warning">
          Ефективне Re ≠ фізичному: через обмеження Ma/τ в'язкість у решітці піднято. Для точного Re — сітка щільніша, менше U або сервер.
        </Alert>
      )}
      <LabeledSlider testId="alpha-slider" label="Кут атаки α" value={a} min={-30} max={30} step={1} onChange={(v) => setAngles(v, b)} display={`${a.toFixed(0)}°`} />
      <LabeledSlider testId="beta-slider" label="Кут ковзання β" value={b} min={-30} max={30} step={1} onChange={(v) => setAngles(a, v)} display={`${b.toFixed(0)}°`} />
      <div className="text-xs text-muted">Кути також задаються гізмо в в'юпорті (кільця навколо моделі). α, β ≠ 0 вмикає «дальнє поле» на стінках.</div>
      <NumberField
        testId="kinematic-viscosity"
        label="ν повітря"
        unit="м²/с"
        step={1e-6}
        value={caseDef.flow.kinematic_viscosity}
        onChange={(v) => setCase((c) => ({ ...c, flow: { ...c.flow, kinematic_viscosity: v } }))}
      />
    </div>
  );
}

function StepGrid() {
  const caseDef = useSimStore((s) => s.caseDef);
  const model = useSimStore((s) => s.model);
  const tunnel = useSimStore((s) => s.tunnel);
  const preset = useSimStore((s) => s.preset);
  const caps = useSimStore((s) => s.caps);
  const planPreview = useSimStore((s) => s.planPreview);
  const setPreset = useSimStore((s) => s.setPreset);
  const ext = caseExtents(caseDef, model ? meshInfoFromGeometry(model.info, model.lengthM).info : null);
  const evals = ext ? evaluatePresets(ext, caps?.maxCells ?? null, tunnel, { particles: planPreview.config.particleCount }) : [];
  const current = evals.find((e) => e.preset.id === preset);
  const blockedLabels = evals.filter((e) => e.blocked).map((e) => `«${e.preset.label}»`);
  const mem = planPreview.memory;
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-2" data-testid="grid-presets">
        {GRID_PRESETS.map((p) => {
          const ev = evals.find((e) => e.preset.id === p.id);
          const blocked = ev?.blocked ?? false;
          return (
            <button
              key={p.id}
              type="button"
              data-testid={`preset-${p.id}`}
              data-blocked={blocked ? "true" : "false"}
              disabled={blocked}
              aria-pressed={preset === p.id}
              title={blocked ? ev?.reason : undefined}
              onClick={() => setPreset(p.id as GridPresetId)}
              className={cx(
                "rounded-md border px-2 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                preset === p.id ? "border-accent-hover bg-accent/20" : "border-line bg-raise hover:brightness-110",
              )}
            >
              <div className="font-medium text-fg">{p.label}</div>
              <div className="tabular text-muted">{p.cellsPerLength} комірок / L</div>
              {ev && <div className="tabular text-muted">{group(ev.plan.cells)} · {formatBytes(ev.memory.totalBytes)}</div>}
            </button>
          );
        })}
      </div>
      {blockedLabels.length > 0 && (
        <DesktopHint
          reason={`${blockedLabels.length === 1 ? "Пресет" : "Пресети"} ${blockedLabels.join(", ")} ${blockedLabels.length === 1 ? "перевищує" : "перевищують"} ліміт ${kindLimit(caps?.kind)} (${caps?.maxCells ? group(caps.maxCells) + " комірок" : "—"}).`}
        />
      )}
      <Stat label="Сітка" value={`${caseDef.domain.nx}×${caseDef.domain.ny}×${caseDef.domain.nz}`} testId="grid-dims" />
      <Stat label="Комірок" value={group(mem.cells)} testId="grid-cells" />
      <Stat label="VRAM (оцінка)" value={formatBytes(mem.totalBytes)} testId="vram-estimate" />
      <Stat label="RAM хоста (маска)" value={formatBytes(mem.hostMaskBytes)} />
      <Stat label="Δx" value={(planPreview.dx * 1000).toFixed(2)} unit="мм" />
      {current?.blocked && <Alert kind="error">Обраний пресет перевищує ліміт пристрою.</Alert>}
      <div className="text-xs text-muted">153 Б/комірку (D3Q19 + маска), +32 Б/частинку, + буфер зрізу.</div>
    </div>
  );
}

function StepRun() {
  const caseDef = useSimStore((s) => s.caseDef);
  const issues = useSimStore((s) => s.issues);
  const setCase = useSimStore((s) => s.setCase);
  const saveRun = useSimStore((s) => s.saveRun);
  const scalars = useSimStore((s) => s.scalars);
  const memoryBytes = useSimStore((s) => s.memoryBytes);
  return (
    <div className="flex flex-col gap-2">
      <NumberField testId="max-steps" label="Макс. кроків" integer min={100} step={1000} value={caseDef.solver?.max_steps ?? 20000} onChange={(v) => setCase((c) => withSolver(c, { max_steps: v }))} />
      <NumberField testId="force-interval" label="K (читання сил)" integer min={1} step={10} value={caseDef.solver?.force_read_interval ?? 100} onChange={(v) => setCase((c) => withSolver(c, { force_read_interval: v }))} />
      {memoryBytes > 0 && <Stat label="Виділено GPU" value={formatBytes(memoryBytes)} />}
      <Button data-testid="save-run" disabled={!scalars} onClick={() => saveRun()}>Зберегти прогін для порівняння</Button>
      <IssueList issues={issues} />
      <div className="text-xs text-muted">Керування запуском — у верхній панелі (Пробіл — старт/пауза, R — скидання).</div>
    </div>
  );
}

export function Wizard() {
  const step = useSimStore((s) => s.step);
  const setStep = useSimStore((s) => s.setStep);
  const issues = useSimStore((s) => s.issues);
  const errors = issues.filter((i) => i.severity === "error").length;
  const body: Record<SimState["step"], React.ReactNode> = {
    1: <StepModel />,
    2: <StepTunnel />,
    3: <StepFlow />,
    4: <StepGrid />,
    5: <StepRun />,
  };
  return (
    <div className="flex flex-col gap-3" data-testid="wizard">
      <ol className="flex gap-1" aria-label="Кроки">
        {STEPS.map((s) => (
          <li key={s.n} className="flex-1">
            <button
              type="button"
              data-testid={`step-${s.n}`}
              aria-current={step === s.n ? "step" : undefined}
              onClick={() => setStep(s.n)}
              className={cx(
                "w-full rounded-md border px-1 py-1.5 text-center text-[11px] leading-tight transition-colors",
                step === s.n ? "border-accent-hover bg-accent/20 text-fg" : "border-line bg-raise text-muted hover:text-fg",
              )}
            >
              <span className="tabular block font-semibold">{s.n}</span>
              {s.label}
            </button>
          </li>
        ))}
      </ol>
      <div data-testid={`step-panel-${step}`}>{body[step]}</div>
      {errors > 0 && step !== 5 && (
        <Alert kind="error" testId="blocking-issues">
          <ul className="list-disc pl-4 text-xs">
            {issues.filter((i) => i.severity === "error").map((i, k) => <li key={k}>{i.message}</li>)}
          </ul>
        </Alert>
      )}
      <div className="flex justify-between">
        <Button variant="ghost" disabled={step === 1} onClick={() => setStep((step - 1) as SimState["step"])}>← Назад</Button>
        <Button variant="ghost" disabled={step === 5} onClick={() => setStep((step + 1) as SimState["step"])}>Далі →</Button>
      </div>
    </div>
  );
}

/** Що робити користувачу при типових помилках ядра (код помилки лишається в `data-kind`). */
const ERROR_HINT: Partial<Record<string, string>> = {
  NonFinite: "Розрахунок розійшовся (NaN). Натисніть «Скинути», зменште швидкість або оберіть щільнішу сітку.",
  Diverged: "Розрахунок нестійкий. Натисніть «Скинути», зменште швидкість або оберіть щільнішу сітку.",
  DeviceLost: "GPU-пристрій втрачено (драйвер або сплячий режим). Перезавантажте сторінку.",
  OutOfMemory: "Не вистачає відеопам'яті. Оберіть нижчу роздільність сітки або десктопну версію.",
  WebGpuUnavailable: "Потрібен браузер із WebGPU (Chrome/Edge 113+) або десктопна версія.",
  AdapterUnavailable: "GPU-адаптер недоступний. Потрібен браузер із WebGPU або десктопна версія.",
};

const STATUS_LABEL: Record<string, string> = {
  idle: "Очікування",
  initializing: "Ініціалізація GPU…",
  ready: "Готово",
  running: "Розрахунок",
  paused: "Пауза",
  error: "Помилка",
  disposed: "Зупинено",
};

/** Старт/Пауза/Скинути + статус (єдиний екземпляр у верхній панелі редактора). */
export function RunControls() {
  const status = useSimStore((s) => s.status);
  const needsInit = useSimStore((s) => s.needsInit);
  const blocking = useSimStore((s) => s.issues.some((i) => i.severity === "error"));
  const error = useSimStore((s) => s.error);
  const start = useSimStore((s) => s.start);
  const pause = useSimStore((s) => s.pause);
  const reset = useSimStore((s) => s.reset);
  const running = status === "running";
  const busy = status === "initializing";
  return (
    <div className="flex items-center gap-2" data-testid="run-controls">
      <Button data-testid="btn-start" variant="primary" disabled={running || busy || blocking} onClick={() => void start()} title="Пробіл">
        Запуск
      </Button>
      <Button data-testid="btn-pause" disabled={!running} onClick={() => pause()} title="Пробіл">Пауза</Button>
      <Button data-testid="btn-reset" disabled={busy} onClick={() => void reset()} title="R">Скинути</Button>
      <span className="text-xs text-muted" data-testid="run-status" data-status={status}>
        {STATUS_LABEL[status] ?? status}
        {needsInit && status !== "idle" ? " · параметри змінено — потрібен перезапуск ядра (Скинути)" : ""}
      </span>
      {error && (
        <span role="alert" data-testid="run-error" data-kind={error.kind} className="max-w-md truncate text-xs text-danger" title={`${error.kind}: ${error.message}`}>
          {ERROR_HINT[error.kind] ?? `${error.kind}: ${error.message}`}
        </span>
      )}
    </div>
  );
}

