import type { DomainSpec } from "@aero-tunnel/api-client/types";
import { estimateMemory, type MemoryEstimate } from "./memory";

export type GridPresetId = "low" | "medium" | "high" | "ultra";

export interface GridPreset {
  id: GridPresetId;
  label: string;
  /** Комірок на характерну довжину L (вздовж потоку). */
  cellsPerLength: number;
}

export const GRID_PRESETS: readonly GridPreset[] = [
  { id: "low", label: "Низька", cellsPerLength: 16 },
  { id: "medium", label: "Середня", cellsPerLength: 24 },
  { id: "high", label: "Висока", cellsPerLength: 36 },
  { id: "ultra", label: "Дуже висока", cellsPerLength: 48 },
];
export const DEFAULT_PRESET: GridPresetId = "medium";

export const presetById = (id: GridPresetId): GridPreset => GRID_PRESETS.find((p) => p.id === id) ?? GRID_PRESETS[1]!;

/** Геометрія труби в одиницях L. */
export interface TunnelOptions {
  /** Відстань вхід -> перед моделлю (L). */
  upstream: number;
  /** Модель -> вихід (L). */
  downstream: number;
  /** Множник поперечних розмірів моделі (блокування ~ 1/lateral²). */
  lateral: number;
}
export const DEFAULT_TUNNEL: TunnelOptions = { upstream: 3, downstream: 8, lateral: 4 };

/** Габарити моделі в метрах: x — вздовж потоку, y — вертикаль, z — розмах. */
export interface ModelExtents {
  x: number;
  y: number;
  z: number;
  /** Циліндр/квазі-2D: тунель по z дорівнює розмаху моделі (екструзія між стінками). */
  fullSpan?: boolean;
}

export interface GridPlan {
  dx: number;
  cellsPerLength: number;
  domain: DomainSpec;
  cells: number;
}

/** Положення центру моделі в домені: єдина конвенція для примітивів і мешів. */
export function defaultModelCenter(d: { size_x: number; size_y: number; size_z: number }): [number, number, number] {
  const total = DEFAULT_TUNNEL.upstream + 1 + DEFAULT_TUNNEL.downstream;
  return [d.size_x * ((DEFAULT_TUNNEL.upstream + 0.5) / total), d.size_y / 2, d.size_z / 2];
}

/**
 * Домен із кубічними комірками: розміри кратні dx = L / cellsPerLength.
 * Центр моделі — за `defaultModelCenter` (upstream:downstream = 3:8).
 */
export function planGrid(model: ModelExtents, cellsPerLength: number, tunnel: TunnelOptions = DEFAULT_TUNNEL): GridPlan {
  const L = model.x;
  const dx = L / cellsPerLength;
  const sx = (tunnel.upstream + 1 + tunnel.downstream) * L;
  const sy = Math.max(tunnel.lateral * model.y, 1.5 * L);
  const sz = model.fullSpan ? model.z : Math.max(tunnel.lateral * model.z, 1.5 * L);
  const n = (s: number, min: number) => Math.max(min, Math.round(s / dx));
  const nx = n(sx, 4);
  const ny = n(sy, 3);
  const nz = n(sz, 3);
  return {
    dx,
    cellsPerLength,
    cells: nx * ny * nz,
    domain: { mode: "3d", size_x: nx * dx, size_y: ny * dx, size_z: nz * dx, nx, ny, nz },
  };
}

export interface PresetAvailability {
  preset: GridPreset;
  plan: GridPlan;
  memory: MemoryEstimate;
  /** Перевищує ліміт комірок браузера/пристрою. */
  blocked: boolean;
  reason?: string;
}

/** Оцінка пресетів: блокує ті, що не вміщуються в `maxCells` (null = ліміт невідомий -> не блокувати). */
export function evaluatePresets(
  model: ModelExtents,
  maxCells: number | null,
  tunnel: TunnelOptions = DEFAULT_TUNNEL,
  opts: { particles?: number; sliceStride?: number } = {},
): PresetAvailability[] {
  return GRID_PRESETS.map((preset) => {
    const plan = planGrid(model, preset.cellsPerLength, tunnel);
    const d = plan.domain;
    const memory = estimateMemory({ nx: d.nx, ny: d.ny, nz: d.nz, particles: opts.particles, sliceStride: opts.sliceStride });
    const blocked = maxCells !== null && plan.cells > maxCells;
    return {
      preset,
      plan,
      memory,
      blocked,
      ...(blocked ? { reason: `${plan.cells.toLocaleString("en-US")} комірок > ліміт браузера ${maxCells!.toLocaleString("en-US")}` } : {}),
    };
  });
}

/** Найближчий пресет за cellsPerLength (для підсвітки). */
export function matchPreset(cellsPerLength: number): GridPresetId | null {
  const p = GRID_PRESETS.find((x) => Math.abs(x.cellsPerLength - cellsPerLength) < 0.5);
  return p?.id ?? null;
}
