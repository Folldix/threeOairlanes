import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { checkStability, deriveFromULat, reynolds, type Issue, type LatticeMapping } from "./units";
import { estimateMemory } from "./memory";

export const DEFAULT_U_LAT = 0.05;
/** Розумна межа пам'яті GPU для вебу (орієнтир). */
export const WEB_MEMORY_WARN_BYTES = 1 << 30;

/**
 * Конфіг WASM `Solver.init` (camelCase). Структурно збігається з типом у
 * `@aero-tunnel/solver-backend` (адаптер не імпортує domain).
 */
export interface LbmSolverConfig {
  nx: number;
  ny: number;
  nuLattice: number;
  uInlet: number;
  charLengthCells: number;
  forceReadbackInterval: number;
  collision: "trt" | "bgk";
  yBoundary: "periodic" | "freeSlip";
  sliceStride: number;
  cylinder?: { cx: number; cy: number; r: number };
}

export function defaultCylinderCase(): CaseCreate {
  // D = 5 см, домен 1 x 0.4 м, 600 x 240 комірок (30 комірок/D), Re ≈ 100.
  return {
    name: "Циліндр, Re≈100",
    geometry: { kind: "cylinder", diameter: 0.05, length: null, center: [0.25, 0.2015, 0] },
    domain: { mode: "2d", size_x: 1.0, size_y: 0.4, size_z: 0.01, nx: 600, ny: 240, nz: 1 },
    flow: { inlet_velocity: 0.03, kinematic_viscosity: 1.516e-5, density: 1.204 },
    reference: { length: 0.05, area: 0.05 * 0.01 },
    solver: { backend: "lbm_wasm", max_steps: 20000, force_read_interval: 100 },
  };
}

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isDim = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 4096;

/** Структурна валідація Case з людськими повідомленнями (мова UI — українська). */
export function validateCase(c: CaseCreate): Issue[] {
  const out: Issue[] = [];
  const err = (path: string, message: string) => out.push({ severity: "error", path, message });
  const warn = (path: string, message: string) => out.push({ severity: "warning", path, message });

  const d = c.domain;
  for (const k of ["size_x", "size_y", "size_z"] as const) {
    if (!isPos(d[k])) err(`domain.${k}`, `Розмір ${k} має бути додатним числом (м).`);
  }
  for (const k of ["nx", "ny", "nz"] as const) {
    if (!isDim(d[k])) err(`domain.${k}`, `${k} має бути цілим від 1 до 4096.`);
  }
  if (d.mode === "2d" && d.nz !== 1) err("domain.nz", "У 2D-режимі nz має дорівнювати 1.");
  if (d.nx < 4) err("domain.nx", "Потрібно щонайменше 4 комірки по X.");
  if (d.ny < 3) err("domain.ny", "Потрібно щонайменше 3 комірки по Y.");

  if (!isPos(c.flow.inlet_velocity)) err("flow.inlet_velocity", "Швидкість потоку має бути > 0 м/с.");
  if (!isPos(c.flow.kinematic_viscosity)) err("flow.kinematic_viscosity", "В'язкість має бути > 0.");
  if (!isPos(c.flow.density)) err("flow.density", "Густина має бути > 0.");
  if (!isPos(c.reference.length)) err("reference.length", "Опорна довжина має бути > 0.");
  if (!isPos(c.reference.area)) err("reference.area", "Опорна площа має бути > 0.");
  if ((c.solver?.force_read_interval ?? 1) < 1) err("solver.force_read_interval", "K має бути ≥ 1.");

  if (isPos(d.size_x) && isPos(d.size_y) && isDim(d.nx) && isDim(d.ny)) {
    const dx = d.size_x / d.nx;
    const dy = d.size_y / d.ny;
    if (Math.abs(dx / dy - 1) > 0.02) {
      err(
        "domain.ny",
        `Комірки не квадратні: dx = ${dx.toExponential(3)} м, dy = ${dy.toExponential(3)} м. Підберіть nx/ny пропорційно розмірам.`,
      );
    }
  }

  if (c.geometry.kind === "mesh") {
    err("geometry", "Сітки (STL/OBJ) ще не підтримуються у вебі — оберіть циліндр.");
  } else if (c.geometry.kind === "sphere") {
    err("geometry", "Сфера потребує 3D-режиму (ще не реалізовано) — оберіть циліндр.");
  } else {
    const g = c.geometry;
    if (!isPos(g.diameter)) err("geometry.diameter", "Діаметр має бути > 0.");
    else if (isPos(d.size_x) && isPos(d.size_y) && isDim(d.nx)) {
      const dx = d.size_x / d.nx;
      const [cx, cy] = g.center ?? [d.size_x * 0.25, d.size_y / 2, 0];
      const r = g.diameter / 2;
      if (g.diameter / dx < 8) warn("geometry.diameter", `Лише ${(g.diameter / dx).toFixed(1)} комірок на діаметр — замало (рекомендовано ≥ 20).`);
      if (cx - r <= dx || cx + r >= d.size_x - dx) err("geometry.center", "Циліндр торкається вхідної/вихідної межі домену по X.");
      if (cy - r < 0 || cy + r > d.size_y) err("geometry.center", "Циліндр виходить за межі домену по Y.");
      if (g.diameter / d.size_y > 0.25) warn("geometry.diameter", "Блокування потоку > 25 %: сильний вплив меж домену.");
    }
  }

  const mem = estimateMemory({ nx: d.nx, ny: d.ny, nz: d.nz, sliceStride: sliceStrideFor(d.nx) });
  if (mem.totalBytes > WEB_MEMORY_WARN_BYTES) warn("domain.nx", "Сітка потребує понад 1 ГіБ пам'яті GPU.");
  return out;
}

export function sliceStrideFor(nx: number): number {
  return Math.max(1, Math.ceil(nx / 1024));
}

export interface SolverPlan {
  config: LbmSolverConfig;
  mapping: LatticeMapping;
  issues: Issue[];
}

export interface PlanOptions {
  targetULat?: number;
  collision?: "trt" | "bgk";
}

/** Case -> конфіг WASM Solver (циліндр у комірках, charLengthCells = D/dx, K) + мапінг одиниць. */
export function caseToSolverPlan(c: CaseCreate, opts: PlanOptions = {}): SolverPlan {
  const issues = validateCase(c);
  const d = c.domain;
  const dx = d.size_x / d.nx;
  const lengthCells = c.reference.length / dx;
  const mapping = deriveFromULat(
    { length: c.reference.length, lengthCells, velocity: c.flow.inlet_velocity, nu: c.flow.kinematic_viscosity },
    opts.targetULat ?? DEFAULT_U_LAT,
  );
  issues.push(...checkStability(mapping));

  const config: LbmSolverConfig = {
    nx: d.nx,
    ny: d.ny,
    nuLattice: mapping.nuLat,
    uInlet: mapping.uLat,
    charLengthCells: lengthCells,
    forceReadbackInterval: c.solver?.force_read_interval ?? 100,
    collision: opts.collision ?? "trt",
    yBoundary: "freeSlip",
    sliceStride: sliceStrideFor(d.nx),
  };
  if (c.geometry.kind === "cylinder") {
    const [cx, cy] = c.geometry.center ?? [d.size_x * 0.25, d.size_y / 2, 0];
    config.cylinder = { cx: cx / dx, cy: cy / dx, r: c.geometry.diameter / 2 / dx };
  }
  return { config, mapping, issues };
}

export const caseToSolverConfig = (c: CaseCreate, o?: PlanOptions): LbmSolverConfig =>
  caseToSolverPlan(c, o).config;

/** Re для кейсу за опорною довжиною. */
export function caseReynolds(c: CaseCreate): number {
  return reynolds(c.flow.inlet_velocity, c.reference.length, c.flow.kinematic_viscosity);
}

export const hasErrors = (issues: Issue[]): boolean => issues.some((i) => i.severity === "error");
