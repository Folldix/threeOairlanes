export type SolverErrorKind =
  | "AdapterUnavailable"
  | "DeviceLost"
  | "Gpu"
  | "InvalidConfig"
  | "NonFinite"
  | "Diverged"
  | "Readback"
  | "Config"
  | "WebGpuUnavailable"
  | "Worker"
  | "Unknown";

export interface SolverError {
  kind: SolverErrorKind;
  message: string;
}

export type BackendStatus = "idle" | "initializing" | "ready" | "running" | "paused" | "error" | "disposed";
export type BackendKind = "wasm" | "tauri";

/** Конфіг ядра (решіткові одиниці). Структурно збігається з `LbmSolverConfig` з domain. */
export interface SolverConfig {
  nx: number;
  ny: number;
  nuLattice: number;
  uInlet: number;
  charLengthCells?: number;
  forceReadbackInterval?: number;
  collision?: "trt" | "bgk";
  yBoundary?: "periodic" | "freeSlip";
  sliceStride?: number;
  cylinder?: { cx: number; cy: number; r: number };
}

export interface SolverInitOptions {
  config: SolverConfig;
  /** Довільна маска перешкод (1 = твердо), nx*ny; передається як Transferable. */
  obstacleMask?: Uint8Array | null;
}

export interface SolverInfo {
  nx: number;
  ny: number;
  nz: number;
  sliceWidth: number;
  sliceHeight: number;
}

export interface Scalars {
  step: number;
  cd: number;
  cl: number;
  fx: number;
  fy: number;
  mlups: number;
}

/** Зріз швидкості: interleaved (ux, uy), решіткові одиниці, індекс 2*(x + width*y). */
export interface VelocitySlice {
  width: number;
  height: number;
  step: number;
  data: Float32Array;
}

export type Unsubscribe = () => void;

export interface SolverBackend {
  readonly kind: BackendKind;
  readonly status: BackendStatus;
  init(opts: SolverInitOptions): Promise<SolverInfo>;
  start(): void;
  pause(): void;
  reset(): void;
  /** Решіткова швидкість набігаючого потоку (перерахунок із м/с робить domain). */
  setInletVelocity(uLat: number): void;
  onScalars(cb: (s: Scalars) => void): Unsubscribe;
  onSlice(cb: (s: VelocitySlice) => void): Unsubscribe;
  onStatus(cb: (s: BackendStatus) => void): Unsubscribe;
  onError(cb: (e: SolverError) => void): Unsubscribe;
  dispose(): void;
}

const KINDS: readonly SolverErrorKind[] = [
  "AdapterUnavailable", "DeviceLost", "Gpu", "InvalidConfig", "NonFinite", "Diverged", "Readback", "Config",
];

/** Розбір повідомлень ядра виду `[Kind] текст`. */
export function parseSolverError(e: unknown): SolverError {
  const raw = e instanceof Error ? e.message : String(e);
  const m = /^\[(\w+)\]\s*([\s\S]*)$/.exec(raw);
  const kind = m?.[1] as SolverErrorKind | undefined;
  if (m && kind && KINDS.includes(kind)) return { kind, message: m[2] ?? raw };
  return { kind: "Unknown", message: raw };
}
