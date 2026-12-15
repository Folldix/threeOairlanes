import { create } from "zustand";
import {
  DEFAULT_PRESET,
  DEFAULT_TUNNEL,
  GRID_PRESETS,
  U_LAT_MAX,
  caseExtents,
  caseToSolverPlan,
  clampInletVelocity,
  defaultCase,
  exampleById,
  guessModelLengthM,
  hasErrors,
  lbmAnglesSupported,
  latticeReynolds,
  latticeVelocity,
  cellReynolds,
  machLattice,
  meshCase,
  meshInfoFromGeometry,
  physicalVelocity,
  presetById,
  primitiveExampleCase,
  regrid,
  reynolds,
  type ExampleId,
  type GridPresetId,
  type Issue,
  type MeshModelInfo,
  type SolverPlan,
  type TunnelOptions,
} from "@aero-tunnel/domain";
import type { CaseCreate } from "@aero-tunnel/api-client/types";
import {
  defaultFieldScale, displayModelFromPositions, loadDisplayModel,
  type DisplayModel, type FieldKind, type FieldScale, type ModelFormat,
} from "@aero-tunnel/render";
import {
  createBackend,
  detectBackendKind,
  parseSolverError,
  sliceNormalSize,
  type BackendCapabilities,
  type BackendStatus,
  type GeometryInfo,
  type ParticleFrame,
  type Scalars,
  type SliceFrame,
  type SliceRequest,
  type SolverBackend,
  type SolverError,
} from "@aero-tunnel/solver-backend";

export type RunStatus = BackendStatus;
export interface ForceSample { step: number; cd: number; cl: number; cs: number }

/** Локальна модель (STL/OBJ/GLB), завантажена користувачем або з прикладів. */
export interface LocalModel {
  id: number;
  name: string;
  format: ModelFormat;
  /** Z-up (CAD) -> Y-up. */
  zUp: boolean;
  /** Вихідні байти (копії віддаються воркеру Transferable). */
  bytes: ArrayBuffer;
  /** `geometryInfo` ядра (одиниці моделі). */
  info: GeometryInfo;
  /** Спільна одинична геометрія для відображення (кеш за вмістом файлу і zUp; розміщується трансформацією меша). */
  display: DisplayModel;
  /** Фізична довжина вздовж потоку, м. */
  lengthM: number;
}

/** Збережений прогін (локальний) для порівняння. */
export interface LocalRun {
  id: string;
  label: string;
  createdAt: number;
  backend: "wasm" | "tauri";
  caseDef: CaseCreate;
  plan: SolverPlan;
  model: LocalModel | null;
  scalars: Scalars | null;
  history: ForceSample[];
  slice: SliceFrame | null;
  /** Решіткова швидкість потоку на момент збереження (для нормування зрізу). */
  uLat: number;
}

export interface SimState {
  caseDef: CaseCreate;
  model: LocalModel | null;
  preset: GridPresetId;
  tunnel: TunnelOptions;
  /** Крок майстра 1..5. */
  step: 1 | 2 | 3 | 4 | 5;

  status: RunStatus;
  scalars: Scalars | null;
  history: ForceSample[];
  error: SolverError | null;
  /** Попередній план за поточним Case (оновлюється при кожній зміні). */
  planPreview: SolverPlan;
  /** План, з яким ініціалізовано ядро (dt, dx зафіксовані до перезапуску). */
  plan: SolverPlan | null;
  /** Issues = валідація плану + динамічні (напр. обмеження uLat). */
  issues: Issue[];
  notices: Issue[];
  needsInit: boolean;
  webgpuAvailable: boolean;
  backendKind: "wasm" | "tauri";
  caps: BackendCapabilities | null;
  geometryBusy: boolean;
  memoryBytes: number;
  /** Нефатальні попередження ядра з останнього `init` (напр. Re_cell > 7). */
  warnings: string[];

  sliceReq: SliceRequest;
  sliceVisible: boolean;
  particlesEnabled: boolean;
  reducedMotion: boolean;
  runs: LocalRun[];

  setStep(s: SimState["step"]): void;
  setCase(patch: (c: CaseCreate) => CaseCreate): void;
  setPreset(p: GridPresetId): void;
  setTunnel(t: Partial<TunnelOptions>): void;
  loadExample(id: ExampleId): Promise<void>;
  loadModelFile(name: string, bytes: ArrayBuffer): Promise<void>;
  setModelLength(m: number): Promise<void>;
  setModelZUp(z: boolean): Promise<void>;
  clearModel(): void;
  setInletVelocity(u: number): void;
  setAngles(alphaDeg: number, betaDeg: number): void;
  start(): Promise<void>;
  pause(): void;
  reset(): Promise<void>;
  dispose(): void;
  /** Створює бекенд (без ініціалізації) і читає його можливості/ліміти для пресетів сітки. */
  probe(): void;
  setSliceReq(patch: Partial<SliceRequest>): void;
  setSliceVisible(v: boolean): void;
  setParticlesEnabled(v: boolean): void;
  saveRun(label?: string): LocalRun | null;
  removeRun(id: string): void;
  /** Підписка на кадри (гарячі дані не потрапляють у zustand). */
  subscribeSlice(cb: (s: SliceFrame) => void): () => void;
  subscribeParticles(cb: (p: ParticleFrame) => void): () => void;
}

// ---- Поза React-станом: бекенд і слухачі кадрів ----
let backend: SolverBackend | null = null;
let geometryLoadedFor: { b: SolverBackend; modelId: number; zUp: boolean } | null = null;
let initPromise: Promise<boolean> | null = null;
const sliceListeners = new Set<(s: SliceFrame) => void>();
const particleListeners = new Set<(p: ParticleFrame) => void>();
let lastSlice: SliceFrame | null = null;
let lastParticles: ParticleFrame | null = null;
let modelSeq = 0;
let runSeq = 0;
/** Бекенд, для якого вже спрацювала автозупинка за `max_steps` (до наступного init/reset). */
let autoStoppedFor: SolverBackend | null = null;

const hasWebGpu = (): boolean => typeof navigator !== "undefined" && "gpu" in navigator;
const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const MAX_HISTORY = 4000;

/** Кеш геометрій для відображення: ключ — довжина + SHA-256 усього файлу + формат + zUp. */
const displayCache = new Map<string, DisplayModel>();
const DISPLAY_CACHE_MAX = 6;

async function modelKey(bytes: ArrayBuffer, format: ModelFormat, zUp: boolean): Promise<string> {
  let hash: string;
  if (typeof crypto !== "undefined" && crypto.subtle) {
    // SHA-256 від УСЬОГО файлу (нативно, швидко); без secure-context — повний FNV-1a як запасний варіант.
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    hash = Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    const u = new Uint8Array(bytes);
    let h = 0x811c9dc5;
    for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i]!, 0x01000193) >>> 0;
    hash = `fnv${h.toString(16)}`;
  }
  return `${format}:${zUp ? "z" : "y"}:${bytes.byteLength}:${hash}`;
}

function cacheDisplay(key: string, m: DisplayModel): void {
  displayCache.set(key, m);
  if (displayCache.size > DISPLAY_CACHE_MAX) {
    const oldest = displayCache.keys().next().value;
    if (oldest !== undefined) displayCache.delete(oldest); // спільна геометрія може ще використовуватись -> GC, без dispose()
  }
}

/**
 * Дев/тестовий хук: `globalThis.__AERO_MAX_CELLS__` (ставиться з `?maxCells=` у dev-збірці веб-клієнта
 * або через `addInitScript` в E2E) примусово занижує ліміт комірок, щоб детерміновано перевіряти
 * підказку переходу в десктоп. У продакшні глобальної змінної немає — ліміт лишається апаратним.
 */
function withDevMaxCells(caps: BackendCapabilities): BackendCapabilities {
  const v = (globalThis as { __AERO_MAX_CELLS__?: unknown }).__AERO_MAX_CELLS__;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? { ...caps, maxCells: Math.min(v, caps.maxCells ?? v) } : caps;
}

function meshInfoOf(m: LocalModel | null): MeshModelInfo | null {
  return m ? meshInfoFromGeometry(m.info, m.lengthM).info : null;
}

function midIndex(req: Pick<SliceRequest, "axis">, d: { nx: number; ny: number; nz: number }): number {
  return Math.floor(sliceNormalSize(req.axis, d) / 2);
}

export const useSimStore = create<SimState>((set, get) => {
  function computePlan(c: CaseCreate, model: LocalModel | null, caps: BackendCapabilities | null, tunnel: TunnelOptions): SolverPlan {
    return caseToSolverPlan(c, { mesh: meshInfoOf(model), maxCells: caps?.maxCells ?? null, zUp: model?.zUp ?? false, tunnel });
  }

  /** Перерахунок попереднього плану після будь-якої зміни; `needsInit` — якщо зміна не «жива». */
  function refresh(patch: Partial<SimState>, needsInit = true): void {
    const s = { ...get(), ...patch };
    const planPreview = computePlan(s.caseDef, s.model, s.caps, s.tunnel);
    const d = s.caseDef.domain;
    // індекс зрізу має лишатись у межах нових розмірів
    const max = sliceNormalSize(s.sliceReq.axis, d) - 1;
    const sliceReq = s.sliceReq.index > max ? { ...s.sliceReq, index: Math.max(0, max >> 1) } : s.sliceReq;
    set({ ...patch, planPreview, issues: [...planPreview.issues, ...s.notices], sliceReq, ...(needsInit ? { needsInit: true } : {}) });
    if (sliceReq !== s.sliceReq) backend?.setSliceRequest(sliceReq);
  }

  function attach(b: SolverBackend): void {
    const live = () => backend === b;
    b.onStatus((status) => {
      if (live()) set({ status });
    });
    b.onScalars((scalars) => {
      if (!live()) return;
      const h = get().history;
      const last = h[h.length - 1];
      let history = h;
      if (!last || scalars.step > last.step) {
        history = h.length >= MAX_HISTORY ? h.filter((_, i) => i % 2 === 0) : h.slice();
        history.push({ step: scalars.step, cd: scalars.cd, cl: scalars.cl, cs: scalars.cs });
      }
      set({ scalars, history });
      const max = get().caseDef.solver?.max_steps;
      // Автозупинка один раз: статус "paused" приходить із воркера асинхронно, а скаляри можуть
      // встигнути прийти ще кілька разів — без прапорця прогін зберігся б у порівняння повторно.
      if (max && scalars.step >= max && get().status === "running" && autoStoppedFor !== b) {
        autoStoppedFor = b;
        b.pause();
        get().saveRun();
      }
    });
    b.onSlice((s) => {
      if (!live()) return; // (в) кадр від попереднього бекенда
      lastSlice = s;
      for (const l of sliceListeners) l(s);
    });
    b.onParticles((p) => {
      if (!live()) return;
      lastParticles = p;
      for (const l of particleListeners) l(p);
    });
    b.onError((error) => {
      if (live()) set({ error });
    });
  }

  function ensureBackend(): SolverBackend {
    if (backend) return backend;
    const b = createBackend();
    backend = b;
    attach(b);
    void b.capabilities().then((caps) => {
      if (backend === b) refresh({ caps: withDevMaxCells(caps) }, false);
    });
    return b;
  }

  async function ensureGeometry(b: SolverBackend): Promise<void> {
    const m = get().model;
    if (!m) return;
    if (geometryLoadedFor?.b === b && geometryLoadedFor.modelId === m.id && geometryLoadedFor.zUp === m.zUp) return;
    await b.loadGeometry(m.bytes.slice(0), { format: m.format, zUp: m.zUp });
    geometryLoadedFor = { b, modelId: m.id, zUp: m.zUp };
  }

  async function initialize(): Promise<boolean> {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const kind = detectBackendKind();
      lastSlice = null;
      lastParticles = null;
      set({ notices: [], error: null, scalars: null, history: [], warnings: [], backendKind: kind });
      refresh({}, false);
      const plan = get().planPreview;
      if (hasErrors(plan.issues)) return false;
      if (kind === "wasm" && !hasWebGpu()) {
        set({
          status: "error",
          error: { kind: "WebGpuUnavailable", message: "WebGPU недоступний у цьому браузері. Використайте Chrome/Edge 113+ або десктопну версію." },
        });
        return false;
      }
      const b = ensureBackend();
      set({ status: "initializing" });
      try {
        if (plan.obstacle.kind === "geometry") await ensureGeometry(b);
        b.setSliceRequest(get().sliceReq);
        b.setParticles({ enabled: get().particlesEnabled });
        const info = await b.init({ config: plan.config, obstacle: plan.obstacle });
        if (backend !== b) return false;
        autoStoppedFor = null;
        set({ plan, needsInit: false, memoryBytes: info.memoryBytes, warnings: info.warnings ?? [] });
        return true;
      } catch (e) {
        if (backend === b) set({ status: "error", error: parseSolverError(e) });
        return false;
      }
    })().finally(() => {
      initPromise = null;
    });
    return initPromise;
  }

  /** Розбирає модель у воркері й робить її поточною; `false` — помилку вже записано в `error`. */
  async function installModel(name: string, bytes: ArrayBuffer, format: ModelFormat, zUp: boolean, lengthM?: number): Promise<boolean> {
    set({ geometryBusy: true, error: null });
    try {
      const b = ensureBackend();
      // Єдиний парсинг — у воркері (WASM): інформація + позиції вершин (Transferable). Кеш за вмістом файлу.
      const key = await modelKey(bytes, format, zUp);
      const cached = displayCache.get(key);
      const info = await b.loadGeometry(bytes.slice(0), { format, zUp, displayMesh: !cached });
      let display = cached;
      if (!display) {
        const positions = b.takeDisplayMesh();
        // запасний шлях: бекенд не віддав меш -> розбір three-лоадером
        display = positions ? displayModelFromPositions(positions) : await loadDisplayModel(bytes.slice(0), format, zUp);
        cacheDisplay(key, display);
      }
      const id = ++modelSeq;
      geometryLoadedFor = { b, modelId: id, zUp };
      const len = lengthM ?? guessModelLengthM(info.size[0]);
      const model: LocalModel = { id, name, format, zUp, bytes, info, display, lengthM: len };
      const { info: mi, scale } = meshInfoFromGeometry(info, len);
      const c = meshCase({ name, scale, info: mi, velocity: get().caseDef.flow.inlet_velocity, preset: get().preset });
      // зберігаємо потік (U, кути) попереднього кейсу
      const prev = get().caseDef;
      c.flow = { ...prev.flow };
      refresh({ model, caseDef: { ...c, solver: prev.solver ?? c.solver } });
      return true;
    } catch (e) {
      set({ error: parseSolverError(e) });
      return false;
    } finally {
      set({ geometryBusy: false });
    }
  }

  const initialCase = defaultCase();
  const initialSlice: SliceRequest = { axis: "xy", index: Math.floor(initialCase.domain.nz / 2), field: "speed" };
  const reduced = prefersReducedMotion();
  const initialPlan = computePlan(initialCase, null, null, DEFAULT_TUNNEL);

  return {
    caseDef: initialCase,
    model: null,
    preset: DEFAULT_PRESET,
    tunnel: DEFAULT_TUNNEL,
    step: 1,
    status: "idle",
    scalars: null,
    history: [],
    error: null,
    planPreview: initialPlan,
    plan: null,
    issues: initialPlan.issues,
    notices: [],
    needsInit: true,
    webgpuAvailable: hasWebGpu(),
    backendKind: detectBackendKind(),
    caps: null,
    geometryBusy: false,
    memoryBytes: 0,
    warnings: [],
    sliceReq: initialSlice,
    sliceVisible: true,
    particlesEnabled: !reduced,
    reducedMotion: reduced,
    runs: [],

    setStep: (step) => set({ step }),

    setCase(patch) {
      refresh({ caseDef: patch(get().caseDef) });
    },

    setPreset(preset) {
      const { caseDef, model, tunnel } = get();
      const ext = caseExtents(caseDef, meshInfoOf(model));
      if (!ext) return set({ preset });
      refresh({ preset, caseDef: regrid(caseDef, ext, presetById(preset).cellsPerLength, tunnel) });
    },

    setTunnel(t) {
      const { caseDef, model, preset, tunnel } = get();
      const next = { ...tunnel, ...t };
      const ext = caseExtents(caseDef, meshInfoOf(model));
      if (!ext) return set({ tunnel: next });
      refresh({ tunnel: next, caseDef: regrid(caseDef, ext, presetById(preset).cellsPerLength, next) });
    },

    async loadExample(id) {
      const def = exampleById(id);
      if (def.file) {
        try {
          const res = await fetch(def.file);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const bytes = await res.arrayBuffer();
          if (!(await installModel(def.title, bytes, "stl", false, def.lengthM))) return;
          const c = get().caseDef;
          // Re прикладу -> швидкість
          refresh({ caseDef: { ...c, name: `${def.title}, Re≈${def.re}`, flow: { ...c.flow, inlet_velocity: (def.re * c.flow.kinematic_viscosity) / c.reference.length, angle_of_attack_deg: 0, sideslip_deg: 0 } } });
        } catch (e) {
          set({ error: { kind: "Unknown", message: `Не вдалося завантажити приклад: ${e instanceof Error ? e.message : String(e)}` } });
        }
        return;
      }
      const c = primitiveExampleCase(id);
      if (!c) return;
      // preset застосовуємо до нового кейсу
      const ext = caseExtents(c, null)!;
      const planned = regrid(c, ext, presetById(get().preset).cellsPerLength, get().tunnel);
      geometryLoadedFor = null;
      backend?.releaseGeometry();
      refresh({ model: null, caseDef: planned, notices: [] });
    },

    async loadModelFile(name, bytes) {
      const ext = name.toLowerCase().split(".").pop();
      const format: ModelFormat = ext === "obj" ? "obj" : ext === "glb" || ext === "gltf" ? "glb" : "stl";
      await installModel(name.replace(/\.[^.]+$/, ""), bytes, format, false);
    },

    async setModelLength(lengthM) {
      const { model, caseDef, preset, tunnel } = get();
      if (!model || !(lengthM > 0)) return;
      const next: LocalModel = { ...model, lengthM };
      const { info, scale } = meshInfoFromGeometry(model.info, lengthM);
      const c = regrid(caseDef, { x: info.sizeM[0], y: info.sizeM[1], z: info.sizeM[2] }, presetById(preset).cellsPerLength, tunnel);
      refresh({
        model: next,
        caseDef: {
          ...c,
          geometry: c.geometry.kind === "mesh" ? { ...c.geometry, scale } : c.geometry,
          reference: { length: lengthM, area: info.frontalAreaM2 },
        },
      });
    },

    async setModelZUp(zUp) {
      const m = get().model;
      if (!m || m.zUp === zUp) return;
      await installModel(m.name, m.bytes, m.format, zUp, m.lengthM);
    },

    clearModel() {
      geometryLoadedFor = null;
      backend?.releaseGeometry();
      const c = primitiveExampleCase("sphere")!;
      refresh({ model: null, caseDef: regrid(c, caseExtents(c, null)!, presetById(get().preset).cellsPerLength, get().tunnel) });
    },

    setInletVelocity(u) {
      const { caseDef, plan, needsInit, status } = get();
      const next = { ...caseDef, flow: { ...caseDef.flow, inlet_velocity: u } };
      if (plan && backend && !needsInit && status !== "error") {
        // dt, dx зафіксовані при ініціалізації: Re змінюється пропорційно U.
        const c = clampInletVelocity(latticeVelocity(u, plan.mapping.dt, plan.mapping.dx));
        backend.setInletVelocity(c.uLat);
        const notices = c.issue ? [c.issue] : [];
        refresh({ caseDef: next, notices }, false);
      } else {
        refresh({ caseDef: next, notices: [] });
      }
    },

    setAngles(alphaDeg, betaDeg) {
      const { caseDef, plan, needsInit, status } = get();
      const next = { ...caseDef, flow: { ...caseDef.flow, angle_of_attack_deg: alphaDeg, sideslip_deg: betaDeg } };
      // Кути поза межами ядра не відправляємо «наживо» (ядро відхилило б їх, а UI показував би інший кут):
      // план отримає блокуючу помилку з поясненням.
      const live = plan && backend && !needsInit && status !== "error" && lbmAnglesSupported(alphaDeg, betaDeg);
      const needsFreestream = (alphaDeg !== 0 || betaDeg !== 0) && plan?.config.wallBoundary !== "freestream";
      if (live && !needsFreestream) {
        backend?.setAngles(alphaDeg, betaDeg);
        refresh({ caseDef: next }, false);
      } else {
        refresh({ caseDef: next });
      }
    },

    async start() {
      if (get().status === "running") return;
      if (!backend || get().needsInit || get().status === "error" || get().status === "idle") {
        if (!(await initialize())) return;
      }
      backend?.start();
    },

    pause() {
      backend?.pause();
    },

    async reset() {
      if (!backend || get().needsInit || get().status === "error" || get().status === "idle") {
        await initialize();
      } else {
        backend.pause();
        backend.reset();
        autoStoppedFor = null;
        set({ scalars: null, history: [] });
      }
    },

    dispose() {
      backend?.dispose();
      backend = null;
      geometryLoadedFor = null;
      lastSlice = null;
      lastParticles = null;
      set({ status: "idle", needsInit: true, plan: null });
    },

    probe() {
      ensureBackend();
    },

    setSliceReq(patch) {
      const cur = get().sliceReq;
      const next: SliceRequest = { ...cur, ...patch };
      if (patch.axis && patch.axis !== cur.axis && patch.index === undefined) next.index = midIndex(next, get().caseDef.domain);
      next.index = Math.min(Math.max(Math.round(next.index), 0), sliceNormalSize(next.axis, get().caseDef.domain) - 1);
      set({ sliceReq: next });
      backend?.setSliceRequest(next);
    },

    setSliceVisible: (sliceVisible) => set({ sliceVisible }),

    setParticlesEnabled(v) {
      set({ particlesEnabled: v });
      backend?.setParticles({ enabled: v });
      if (!v) for (const l of particleListeners) l({ count: 0, step: 0, data: new Float32Array(0) });
    },

    saveRun(label) {
      const s = get();
      const plan = s.plan;
      if (!plan || !s.scalars) return null;
      const id = `local-${++runSeq}`;
      const run: LocalRun = {
        id,
        label: label ?? `${s.caseDef.name} #${runSeq}`,
        createdAt: Date.now(),
        backend: s.backendKind,
        caseDef: JSON.parse(JSON.stringify(s.caseDef)) as CaseCreate,
        plan,
        model: s.model,
        scalars: s.scalars,
        history: s.history.slice(),
        slice: lastSlice,
        uLat: liveMetrics(s).uLat,
      };
      set({ runs: [...s.runs, run] });
      return run;
    },

    removeRun: (id) => set({ runs: get().runs.filter((r) => r.id !== id) }),

    subscribeSlice(cb) {
      sliceListeners.add(cb);
      if (lastSlice) cb(lastSlice);
      return () => sliceListeners.delete(cb);
    },
    subscribeParticles(cb) {
      particleListeners.add(cb);
      if (lastParticles) cb(lastParticles);
      return () => particleListeners.delete(cb);
    },
  };
});

/**
 * Шкала поля для зрізу з ядра. Фактично ядро віддає швидкість/|ω| у решіткових одиницях БЕЗ ділення на uInlet
 * (на вході |u| = u_lat), тому нормуємо тут: u/U∞ = u/u_lat, ωL/U∞ = ω·L_cells/u_lat; Cp — безрозмірний.
 */
export function fieldScaleFor(field: FieldKind, charLengthCells: number, uLat: number): FieldScale {
  const s = defaultFieldScale(field, 1);
  const inv = uLat > 0 ? 1 / uLat : 1;
  return { ...s, scale: field === "cp" ? 1 : field === "vorticity" || field === "vorticityN" ? charLengthCells * inv : inv };
}

export interface LiveMetrics {
  /** Фізичне Re. */
  re: number;
  /** Ефективне (решіткове) Re. */
  reEffective: number;
  ma: number;
  uLat: number;
  tau: number;
  /** Коміркове Re = u_lat/nu_lat (поріг TRT = 7). */
  reCell: number;
  /** Макс. фізична швидкість для слайдера (за ліміту ядра при зафіксованих dt, dx). */
  velocityMax: number;
}

/** Живі Re, Ma, u_lat для поточного U (з урахуванням зафіксованих dt, dx, якщо ядро ініціалізовано). */
export function liveMetrics(s: Pick<SimState, "caseDef" | "plan" | "planPreview" | "needsInit">): LiveMetrics {
  const { caseDef, plan, planPreview, needsInit } = s;
  const U = caseDef.flow.inlet_velocity;
  const re = reynolds(U, caseDef.reference.length, caseDef.flow.kinematic_viscosity);
  const p = plan && !needsInit ? plan : null;
  const m = (p ?? planPreview).mapping;
  const uLat = p ? Math.min(latticeVelocity(U, m.dt, m.dx), U_LAT_MAX) : m.uLat;
  return {
    re,
    reEffective: latticeReynolds(uLat, m.lengthCells, m.nuLat),
    ma: machLattice(uLat),
    uLat,
    tau: m.tau,
    reCell: cellReynolds(uLat, m.nuLat),
    velocityMax: physicalVelocity(U_LAT_MAX * 0.8, m.dt, m.dx),
  };
}

export { GRID_PRESETS };
