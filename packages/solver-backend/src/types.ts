export type SolverErrorKind =
  | "AdapterUnavailable"
  | "DeviceRequest"
  | "DeviceLost"
  | "Gpu"
  | "OutOfMemory"
  | "InvalidConfig"
  | "NonFinite"
  | "Diverged"
  | "Readback"
  | "Config"
  | "Internal"
  // геометрія (crates/geometry)
  | "Stl"
  | "Obj"
  | "Glb"
  | "UnsupportedFormat"
  | "EmptyMesh"
  | "NonFiniteVertex"
  | "Degenerate"
  | "InvalidGrid"
  | "GridTooLarge"
  | "LimitExceeded"
  // клієнтські
  | "WebGpuUnavailable"
  | "Worker"
  | "Unknown";

export interface SolverError {
  kind: SolverErrorKind;
  message: string;
}

export type BackendStatus = "idle" | "initializing" | "ready" | "running" | "paused" | "error" | "disposed";
export type BackendKind = "wasm" | "tauri";

export type WallBoundary = "freeSlip" | "noSlip" | "periodic" | "freestream";

/** Конфіг ядра (решіткові одиниці). Структурно збігається з `LbmSolverConfig` з domain і з camelCase-конфігом WASM. */
export interface SolverConfig {
  nx: number;
  ny: number;
  nz: number;
  nuLattice: number;
  uInlet: number;
  angleOfAttackDeg?: number;
  sideslipDeg?: number;
  /** Типова умова для обох бічних напрямків (y, z), якщо `wallBoundaryY/Z` не задані. */
  wallBoundary?: WallBoundary;
  /** Стінки по y (верх/низ). α ≠ 0 вимагає "freestream". */
  wallBoundaryY?: WallBoundary;
  /** Стінки по z (бічні). β ≠ 0 вимагає "freestream"; для квазі-2D — "periodic" або "freeSlip". */
  wallBoundaryZ?: WallBoundary;
  charLengthCells?: number;
  refAreaCells?: number;
  forceReadbackInterval?: number;
  sliceStride?: number;
  sliceFormat?: "f32" | "f16";
  particleCount?: number;
  particleLifetimeSteps?: number;
  collision?: "trt" | "bgk";
}

/** Перешкода (координати в комірках; x — потік, y — вертикаль, z — розмах). */
export type ObstacleSpec =
  | { kind: "sphere"; cx: number; cy: number; cz: number; r: number }
  /** Циліндр віссю вздовж z, `z0..z1` — діапазон комірок по z. */
  | { kind: "cylinder"; cx: number; cy: number; r: number; z0: number; z1: number }
  /** Довільна маска `nx*ny*nz`, `x + nx*(y + ny*z)`, 1 = тверде. Передається як Transferable (буфер відчужується). */
  | { kind: "mask"; mask: Uint8Array }
  /** Геометрія, раніше завантажена `loadGeometry`: розміщується і вокселізується у воркері/ядрі. */
  | { kind: "geometry"; zUp: boolean; lengthCells: number; center: [number, number, number] };

export interface SolverInitOptions {
  config: SolverConfig;
  obstacle?: ObstacleSpec | null;
}

export interface SolverInfo {
  nx: number;
  ny: number;
  nz: number;
  /** Виділено відеопам'яті, байт (`memoryBytes()` ядра). */
  memoryBytes: number;
  /** Масштаб, застосований до моделі при розміщенні (комірок на одиницю моделі), якщо була геометрія. */
  placementScale?: number;
  /** Нефатальні попередження ядра при ініціалізації (напр. `Re_cell > 7`). */
  warnings?: string[];
}

export type SliceAxis = "xy" | "xz" | "yz";
export type SliceField = "speed" | "ux" | "uy" | "uz" | "cp" | "vorticity" | "vorticityN";
/** `vorticityN` — знакова проєкція ω на нормаль зрізу (xy→ωz, xz→ωy, yz→ωx). */

export interface SliceRequest {
  axis: SliceAxis;
  /** Індекс комірки вздовж нормалі (xy -> z, xz -> y, yz -> x). */
  index: number;
  field: SliceField;
}

export interface Scalars {
  step: number;
  cd: number;
  cl: number;
  cs: number;
  fx: number;
  fy: number;
  fz: number;
  mlups: number;
  /** Коміркове Re = |u|/ν (поріг ризику TRT = 7). */
  reCell: number;
  /** Ризик нестабільності TRT: `reCell > 7` або знайдено комірки з локальним |u|/ν > 7. */
  trtRisk: boolean;
}

/**
 * Зріз поля: індекс `ox + width*oy` (xy: (x,y); xz: (x,z); yz: (y,z)). Швидкість і |ω| нормовані на uInlet,
 * Cp = 2(ρ-1)/(3U²). `f16` — сирі біти IEEE half (див. `sliceToFloat32`). Тверді комірки = 0.
 */
export interface SliceFrame extends SliceRequest {
  width: number;
  height: number;
  step: number;
  format: "f32" | "f16";
  data: Float32Array | Uint16Array;
}

/** Трасери: stride 4 `[x, y, z, age]`, координати в комірках (центр комірки i = i + 0.5). */
export interface ParticleFrame {
  count: number;
  step: number;
  data: Float32Array;
}

export interface ParticleOptions {
  enabled: boolean;
  /** Скільки трасерів читати (<= particleCount). */
  maxCount?: number;
}

export type GeometryFormat = "stl" | "obj" | "glb";

export interface GeometryInfo {
  triangles: number;
  aabb: { min: [number, number, number]; max: [number, number, number] };
  size: [number, number, number];
  /** L — протяжність вздовж потоку (одиниці моделі). */
  length: number;
  /** A — фронтальна площа (одиниці моделі²). */
  frontalArea: number;
  volume: number;
  closed: boolean;
  openEdges: number;
  nonManifoldEdges: number;
  orientationConflicts: number;
  degenerateTriangles: number;
}

export interface LoadGeometryOptions {
  format?: GeometryFormat;
  /** Z-up (CAD) -> Y-up перед аналізом. */
  zUp?: boolean;
  alphaDeg?: number;
  betaDeg?: number;
  /** Повернути також позиції вершин для відображення (див. `takeDisplayMesh`). */
  displayMesh?: boolean;
}

/** Підтримувані можливості бекенда (для бейджа точності, пресетів сітки, підказки «Відкрити в десктопі»). */
export interface BackendCapabilities {
  kind: BackendKind;
  /** Доступний ли GPU/ядро. */
  available: boolean;
  /** Ліміт комірок: min(maxStorageBufferBindingSize, maxBufferSize)/76; `null` — невідомий. */
  maxCells: number | null;
  maxBufferBytes: number | null;
  adapterName: string | null;
  /** Розбір/вокселізація геометрії всередині бекенда. */
  geometryParsing: boolean;
  particles: boolean;
  sliceFormats: ("f32" | "f16")[];
}

export type Unsubscribe = () => void;

export interface SolverBackend {
  readonly kind: BackendKind;
  readonly status: BackendStatus;
  capabilities(): Promise<BackendCapabilities>;
  /**
   * Парсинг моделі у воркері/ядрі (Transferable: буфер `data` відчужується). Повертає `geometryInfo`;
   * саму геометрію бекенд зберігає (байти) для наступного `init({obstacle:{kind:"geometry"}})`.
   */
  loadGeometry(data: ArrayBuffer, opts?: LoadGeometryOptions): Promise<GeometryInfo>;
  /**
   * Позиції вершин (Y-up після `zUp`, трикутники без індексації, 9 float на трикутник) останньої `loadGeometry`
   * з `displayMesh: true`; одноразово (повторний виклик -> `null`). `null` — бекенд не віддає (десктоп):
   * тоді UI розбирає модель окремо.
   */
  takeDisplayMesh(): Float32Array | null;
  releaseGeometry(): void;
  init(opts: SolverInitOptions): Promise<SolverInfo>;
  start(): void;
  pause(): void;
  reset(): void;
  /** Решіткова швидкість набігаючого потоку (перерахунок із м/с робить domain), [0, 0.2]. */
  setInletVelocity(uLat: number): void;
  /** Кути атаки/ковзання на льоту (без реалокації); для ≠ 0 потрібен `wallBoundary:"freestream"`. */
  setAngles(alphaDeg: number, betaDeg: number): void;
  /** Потік зрізів: поточний запит передається регулярно під час розрахунку і один раз при зміні запиту. `null` — вимкнути. */
  setSliceRequest(req: SliceRequest | null): void;
  setParticles(opts: ParticleOptions): void;
  onScalars(cb: (s: Scalars) => void): Unsubscribe;
  onSlice(cb: (s: SliceFrame) => void): Unsubscribe;
  onParticles(cb: (p: ParticleFrame) => void): Unsubscribe;
  onStatus(cb: (s: BackendStatus) => void): Unsubscribe;
  onError(cb: (e: SolverError) => void): Unsubscribe;
  dispose(): void;
}

const KINDS: readonly SolverErrorKind[] = [
  "AdapterUnavailable", "DeviceRequest", "DeviceLost", "Gpu", "OutOfMemory", "InvalidConfig", "NonFinite", "Diverged",
  "Readback", "Config", "Internal", "Stl", "Obj", "Glb", "UnsupportedFormat", "EmptyMesh", "NonFiniteVertex",
  "Degenerate", "InvalidGrid", "GridTooLarge", "LimitExceeded",
];

/** Розбір повідомлень ядра виду `[Kind] текст`. */
export function parseSolverError(e: unknown): SolverError {
  if (typeof e === "object" && e !== null && "kind" in e && "message" in e && typeof (e as SolverError).kind === "string") {
    return e as SolverError;
  }
  const raw = e instanceof Error ? e.message : String(e);
  const m = /^\[(\w+)\]\s*([\s\S]*)$/.exec(raw);
  const kind = m?.[1] as SolverErrorKind | undefined;
  if (m && kind && KINDS.includes(kind)) return { kind, message: m[2] ?? raw };
  return { kind: "Unknown", message: raw };
}

/** IEEE half-біти -> f32 (для `sliceFormat: "f16"`). */
export function halfToFloat(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * 2 ** -14 * (f / 1024);
  if (e === 0x1f) return f ? NaN : s ? -Infinity : Infinity;
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
}

/** Зріз як Float32Array (для `f32` — без копії). */
export function sliceToFloat32(frame: Pick<SliceFrame, "format" | "data">): Float32Array {
  if (frame.data instanceof Float32Array) return frame.data;
  const out = new Float32Array(frame.data.length);
  for (let i = 0; i < out.length; i++) out[i] = halfToFloat(frame.data[i]!);
  return out;
}

/** Довжина осі, перпендикулярної до площини (діапазон `index` = [0, n-1]). */
export function sliceNormalSize(axis: SliceAxis, dims: { nx: number; ny: number; nz: number }): number {
  return axis === "xy" ? dims.nz : axis === "xz" ? dims.ny : dims.nx;
}

export class Emitter<T> {
  private subs = new Set<(v: T) => void>();
  on(cb: (v: T) => void): Unsubscribe {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  emit(v: T): void {
    for (const cb of this.subs) cb(v);
  }
}
