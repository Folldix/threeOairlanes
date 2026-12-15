import type { CaseCreate, SolverSpec } from "@aero-tunnel/api-client/types";
import {
  cellReynolds,
  checkStability,
  clampInletVelocity,
  deriveEffective,
  reMismatchIssue,
  reynolds,
  trtRiskIssue,
  type EffectiveMapping,
  type Issue,
} from "./units";
import { estimateMemory, type MemoryEstimate } from "./memory";
import {
  DEFAULT_PRESET,
  DEFAULT_TUNNEL,
  defaultModelCenter,
  planGrid,
  presetById,
  type GridPresetId,
  type ModelExtents,
  type TunnelOptions,
} from "./presets";

export const DEFAULT_U_LAT = 0.05;
/** Розумна межа пам'яті GPU для вебу (орієнтир, попередження). */
export const WEB_MEMORY_WARN_BYTES = 2 * 1024 ** 3;
export const DEFAULT_PARTICLES = 30000;
/** Межа кутів α, β у контракті `Case` (сервер OpenFOAM приймає ±90°). */
export const MAX_ANGLE_DEG = 90;
/**
 * Межа кутів α, β локального ядра LBM (`validate_angles` у `crates/solver-core/src/config3d.rs`):
 * поворот вектора входу при «дальньому полі» на стінках стабільний лише до ±60°.
 */
export const LBM_MAX_ANGLE_DEG = 60;
export const AIR_NU = 1.516e-5;
export const AIR_RHO = 1.204;
/** Фіктивний id для локальної моделі до завантаження на сервер. */
export const LOCAL_GEOMETRY_ID = "00000000-0000-0000-0000-000000000000";

export type WallBoundary = "freeSlip" | "noSlip" | "periodic" | "freestream";

/**
 * Конфіг WASM `Solver.init` (camelCase; невідомі поля — помилка ядра). Структурно збігається з
 * `SolverConfig` з `@aero-tunnel/solver-backend` (адаптер не імпортує domain).
 */
export interface LbmSolverConfig {
  nx: number;
  ny: number;
  nz: number;
  nuLattice: number;
  uInlet: number;
  angleOfAttackDeg: number;
  sideslipDeg: number;
  /** Типова умова (= y), для зворотної сумісності. */
  wallBoundary: WallBoundary;
  /** Верх/низ труби: "freestream", якщо α ≠ 0, інакше "freeSlip". */
  wallBoundaryY: WallBoundary;
  /** Бічні стінки: "freestream", якщо β ≠ 0; для квазі-2D (екструзія на всю ширину) "periodic"; інакше "freeSlip". */
  wallBoundaryZ: WallBoundary;
  charLengthCells: number;
  refAreaCells: number;
  forceReadbackInterval: number;
  sliceStride: number;
  sliceFormat: "f32" | "f16";
  particleCount: number;
  particleLifetimeSteps: number;
  collision: "trt" | "bgk";
}

/** Перешкода в комірках (структурно збігається з `ObstacleSpec` solver-backend). */
export type ObstaclePlan =
  | { kind: "sphere"; cx: number; cy: number; cz: number; r: number }
  | { kind: "cylinder"; cx: number; cy: number; r: number; z0: number; z1: number }
  | { kind: "geometry"; zUp: boolean; lengthCells: number; center: [number, number, number] };

/** Габарити моделі (м) + топологія для валідації; для мешів — результат `geometryInfo` у метрах. */
export interface MeshModelInfo {
  /** Розміри AABB, м (x — вздовж потоку). */
  sizeM: [number, number, number];
  frontalAreaM2: number;
  closed: boolean;
  openEdges: number;
  nonManifoldEdges: number;
  triangles: number;
}

export function sphereCase(opts: { name?: string; diameter: number; velocity: number; preset?: GridPresetId }): CaseCreate {
  return buildCase({
    name: opts.name ?? "Сфера",
    geometry: { kind: "sphere", diameter: opts.diameter, center: null },
    extents: { x: opts.diameter, y: opts.diameter, z: opts.diameter },
    area: (Math.PI * opts.diameter ** 2) / 4,
    velocity: opts.velocity,
    preset: opts.preset,
  });
}

export function cylinderCase(opts: { name?: string; diameter: number; span?: number; velocity: number; preset?: GridPresetId }): CaseCreate {
  const span = opts.span ?? opts.diameter;
  return buildCase({
    name: opts.name ?? "Циліндр",
    geometry: { kind: "cylinder", diameter: opts.diameter, length: span, center: null },
    extents: { x: opts.diameter, y: opts.diameter, z: span, fullSpan: true },
    area: opts.diameter * span,
    velocity: opts.velocity,
    preset: opts.preset,
  });
}

/** Меш із локального файлу: `scale` — метрів на одиницю моделі, `info.sizeM` вже в метрах. */
export function meshCase(opts: {
  name: string;
  geometryId?: string;
  scale: number;
  info: MeshModelInfo;
  velocity: number;
  preset?: GridPresetId;
}): CaseCreate {
  return buildCase({
    name: opts.name,
    geometry: { kind: "mesh", geometry_id: opts.geometryId ?? LOCAL_GEOMETRY_ID, scale: opts.scale },
    extents: { x: opts.info.sizeM[0], y: opts.info.sizeM[1], z: opts.info.sizeM[2] },
    area: opts.info.frontalAreaM2,
    velocity: opts.velocity,
    preset: opts.preset,
  });
}

export function defaultCase(): CaseCreate {
  // Сфера D = 5 см, Re = 100 (стаціонарний осесиметричний режим, Cd ≈ 1.09).
  const D = 0.05;
  return sphereCase({ name: "Сфера, Re≈100", diameter: D, velocity: (100 * AIR_NU) / D });
}
/** Сумісність зі старою назвою. */
export const defaultCylinderCase = (): CaseCreate =>
  cylinderCase({ name: "Циліндр, Re≈100", diameter: 0.05, velocity: (100 * AIR_NU) / 0.05 });

interface BuildArgs {
  name: string;
  geometry: CaseCreate["geometry"];
  extents: ModelExtents;
  area: number;
  velocity: number;
  preset?: GridPresetId | undefined;
  tunnel?: TunnelOptions;
  alpha?: number;
  beta?: number;
  nu?: number;
  maxSteps?: number;
}

export function buildCase(a: BuildArgs): CaseCreate {
  const plan = planGrid(a.extents, presetById(a.preset ?? DEFAULT_PRESET).cellsPerLength, a.tunnel ?? DEFAULT_TUNNEL);
  return {
    name: a.name,
    geometry: a.geometry,
    domain: plan.domain,
    flow: {
      inlet_velocity: a.velocity,
      kinematic_viscosity: a.nu ?? AIR_NU,
      density: AIR_RHO,
      angle_of_attack_deg: a.alpha ?? 0,
      sideslip_deg: a.beta ?? 0,
      turbulence_intensity: 0.01,
    },
    reference: { length: a.extents.x, area: a.area },
    solver: { backend: "lbm_wasm", max_steps: 20000, force_read_interval: 100, mesh_refinement_level: 3 },
  };
}

/** Перебудова домену кейсу під новий пресет/труби (модель і потік зберігаються). */
export function regrid(c: CaseCreate, extents: ModelExtents, cellsPerLength: number, tunnel: TunnelOptions = DEFAULT_TUNNEL): CaseCreate {
  const plan = planGrid(extents, cellsPerLength, tunnel);
  const geometry =
    c.geometry.kind === "mesh" ? c.geometry : { ...c.geometry, center: null };
  return { ...c, geometry, domain: plan.domain };
}

/** Габарити моделі кейсу, м (для мешів — з `info`). */
export function caseExtents(c: CaseCreate, mesh?: MeshModelInfo | null): ModelExtents | null {
  const g = c.geometry;
  if (g.kind === "sphere") return { x: g.diameter, y: g.diameter, z: g.diameter };
  if (g.kind === "cylinder") return { x: g.diameter, y: g.diameter, z: g.length ?? g.diameter, fullSpan: true };
  return mesh ? { x: mesh.sizeM[0], y: mesh.sizeM[1], z: mesh.sizeM[2] } : null;
}

/**
 * Центр моделі, м (явний `center` примітива або конвенція `defaultModelCenter`).
 * `tunnel` — налаштування труби, з якими будувався домен (відстань до входу/виходу в L).
 */
export function modelCenter(c: CaseCreate, tunnel: TunnelOptions = DEFAULT_TUNNEL): [number, number, number] {
  const g = c.geometry;
  if (g.kind !== "mesh" && g.center) return [g.center[0], g.center[1], g.center[2]];
  return defaultModelCenter(c.domain, tunnel);
}

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isDim = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 4096;

export interface ValidateOptions {
  mesh?: MeshModelInfo | null;
  /** Ліміт комірок пристрою (`null`/`undefined` — невідомий). */
  maxCells?: number | null;
  wallBoundary?: WallBoundary;
  particleCount?: number;
  /** Налаштування труби (положення моделі по X); типово `DEFAULT_TUNNEL`. */
  tunnel?: TunnelOptions;
}

/** Структурна валідація Case з людськими повідомленнями (мова UI — українська). */
export function validateCase(c: CaseCreate, opts: ValidateOptions = {}): Issue[] {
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
  if (d.nx < 4) err("domain.nx", "Потрібно щонайменше 4 комірки по X.");
  if (d.ny < 3) err("domain.ny", "Потрібно щонайменше 3 комірки по Y.");
  if (d.nz < 3) err("domain.nz", "Потрібно щонайменше 3 комірки по Z.");

  if (!isPos(c.flow.inlet_velocity)) err("flow.inlet_velocity", "Швидкість потоку має бути > 0 м/с.");
  if (!isPos(c.flow.kinematic_viscosity)) err("flow.kinematic_viscosity", "В'язкість має бути > 0.");
  if (!isPos(c.flow.density)) err("flow.density", "Густина має бути > 0.");
  if (!isPos(c.reference.length)) err("reference.length", "Опорна довжина має бути > 0.");
  if (!isPos(c.reference.area)) err("reference.area", "Опорна площа має бути > 0.");
  if ((c.solver?.force_read_interval ?? 1) < 1) err("solver.force_read_interval", "K має бути ≥ 1.");

  const alpha = c.flow.angle_of_attack_deg ?? 0;
  const beta = c.flow.sideslip_deg ?? 0;
  for (const [k, v] of [["angle_of_attack_deg", alpha], ["sideslip_deg", beta]] as const) {
    if (!Number.isFinite(v) || Math.abs(v) > MAX_ANGLE_DEG) err(`flow.${k}`, `Кут має бути в межах ±${MAX_ANGLE_DEG}°.`);
  }
  if ((alpha !== 0 || beta !== 0) && opts.wallBoundary !== undefined && opts.wallBoundary !== "freestream") {
    err("solver.wall_boundary", "Для α, β ≠ 0 потрібна умова на стінках «freestream» (дальнє поле).");
  }

  if (isPos(d.size_x) && isPos(d.size_y) && isPos(d.size_z) && isDim(d.nx) && isDim(d.ny) && isDim(d.nz)) {
    const dx = d.size_x / d.nx;
    const worst = Math.max(Math.abs(d.size_y / d.ny / dx - 1), Math.abs(d.size_z / d.nz / dx - 1));
    if (worst > 0.02) {
      err("domain.ny", `Комірки не кубічні (dy/dx або dz/dx відхиляється на ${(worst * 100).toFixed(1)} %). Підберіть n* пропорційно розмірам.`);
    }
  }

  const g = c.geometry;
  const dxm = isPos(d.size_x) && isDim(d.nx) ? d.size_x / d.nx : NaN;
  if (g.kind === "sphere" || g.kind === "cylinder") {
    if (!isPos(g.diameter)) err("geometry.diameter", "Діаметр має бути > 0.");
    else if (Number.isFinite(dxm)) {
      const r = g.diameter / 2;
      const [cx, cy, cz] = modelCenter(c, opts.tunnel);
      if (g.diameter / dxm < 8) warn("geometry.diameter", `Лише ${(g.diameter / dxm).toFixed(1)} комірок на діаметр — замало (рекомендовано ≥ 16).`);
      if (cx - r <= dxm || cx + r >= d.size_x - dxm) err("geometry.center", "Модель торкається вхідної/вихідної межі домену по X.");
      if (cy - r < 0 || cy + r > d.size_y) err("geometry.center", "Модель виходить за межі домену по Y.");
      if (g.kind === "sphere" && (cz - r < 0 || cz + r > d.size_z)) err("geometry.center", "Модель виходить за межі домену по Z.");
      const block = g.kind === "sphere" ? (Math.PI * r * r) / (d.size_y * d.size_z) : g.diameter / d.size_y;
      if (block > 0.1) warn("geometry.diameter", `Блокування потоку ${(block * 100).toFixed(0)} % (> 10 %): сильний вплив стінок труби.`);
    }
  } else {
    const m = opts.mesh;
    if (!m) err("geometry", "Завантажте модель (STL/OBJ/GLB) або оберіть приклад.");
    else {
      if (!m.closed) warn("geometry", `Модель не замкнена (відкритих ребер: ${m.openEdges}, неманіфолдних: ${m.nonManifoldEdges}): вокселізація може дати хибні результати.`);
      if (Number.isFinite(dxm)) {
        const [cx, cy, cz] = modelCenter(c, opts.tunnel);
        const [sx, sy, sz] = m.sizeM;
        if (cx - sx / 2 <= dxm || cx + sx / 2 >= d.size_x - dxm) err("geometry.center", "Модель торкається вхідної/вихідної межі домену по X.");
        if (cy - sy / 2 < 0 || cy + sy / 2 > d.size_y || cz - sz / 2 < 0 || cz + sz / 2 > d.size_z) {
          err("geometry.center", "Модель виходить за межі домену (збільште поперечні розміри труби).");
        }
        if (sx / dxm < 12) warn("geometry.diameter", `Лише ${(sx / dxm).toFixed(1)} комірок уздовж моделі — замало.`);
        const block = c.reference.area / (d.size_y * d.size_z);
        if (block > 0.1) warn("geometry.diameter", `Блокування потоку ${(block * 100).toFixed(0)} % (> 10 %).`);
      }
    }
  }

  const mem = estimateMemory({ nx: d.nx, ny: d.ny, nz: d.nz, sliceStride: 1, particles: opts.particleCount ?? 0 });
  if (opts.maxCells != null && mem.cells > opts.maxCells) {
    err("domain.nx", `Сітка (${mem.cells.toLocaleString("en-US")} комірок) перевищує ліміт пристрою (${opts.maxCells.toLocaleString("en-US")}). Оберіть нижчу роздільність або десктоп.`);
  } else if (mem.totalBytes > WEB_MEMORY_WARN_BYTES) {
    warn("domain.nx", "Сітка потребує понад 2 ГіБ пам'яті GPU.");
  }
  return out;
}

export function sliceStrideFor(nx: number, ny = 1, nz = 1): number {
  return Math.max(1, Math.ceil(Math.max(nx, ny, nz) / 1024));
}

export function wallBoundaryFor(c: Pick<CaseCreate, "flow">, requested?: WallBoundary): WallBoundary {
  const angled = (c.flow.angle_of_attack_deg ?? 0) !== 0 || (c.flow.sideslip_deg ?? 0) !== 0;
  if (angled) return "freestream";
  return requested ?? "freeSlip";
}

/**
 * Умови на бічних стінках за правилами ядра: α ≠ 0 -> y = freestream, β ≠ 0 -> z = freestream.
 * Квазі-2D (тіло на всю ширину по z, β = 0) -> z = periodic (freestream при малому nz нестабільний).
 */
export function wallBoundariesFor(
  c: Pick<CaseCreate, "flow">,
  opts: { requested?: WallBoundary; quasi2D?: boolean } = {},
): { y: WallBoundary; z: WallBoundary } {
  const alpha = (c.flow.angle_of_attack_deg ?? 0) !== 0;
  const beta = (c.flow.sideslip_deg ?? 0) !== 0;
  const base = opts.requested ?? "freeSlip";
  const y: WallBoundary = alpha ? "freestream" : base;
  const z: WallBoundary = beta ? "freestream" : opts.quasi2D && base === "freeSlip" ? "periodic" : base;
  return { y, z };
}

export interface SolverPlan {
  config: LbmSolverConfig;
  obstacle: ObstaclePlan;
  mapping: EffectiveMapping;
  issues: Issue[];
  /** Розмір комірки, м. */
  dx: number;
  memory: MemoryEstimate;
}

export interface PlanOptions extends ValidateOptions {
  targetULat?: number;
  collision?: "trt" | "bgk";
  sliceFormat?: "f32" | "f16";
  /** Модель із Z-up (CAD): перед вокселізацією (x,y,z)->(x,z,-y). */
  zUp?: boolean;
}

/** Case -> конфіг WASM Solver + перешкода в комірках + мапінг одиниць (з обмеженням в'язкості). */
export function caseToSolverPlan(c: CaseCreate, opts: PlanOptions = {}): SolverPlan {
  const walls = wallBoundariesFor(c, { requested: opts.wallBoundary, quasi2D: isQuasi2D(c, opts.mesh) });
  const wall = walls.y;
  const particleCount = opts.particleCount ?? DEFAULT_PARTICLES;
  // α/β-перевірка валідації: потрібна freestream по відповідній осі (а не по обох).
  const issues = validateCase(c, { ...opts, wallBoundary: walls.y === "freestream" || walls.z === "freestream" ? "freestream" : wall, particleCount });
  const d = c.domain;
  const dx = d.size_x / d.nx;
  const lengthCells = c.reference.length / dx;
  const uLatTarget = opts.targetULat ?? DEFAULT_U_LAT;
  const mapping = deriveEffective(
    { length: c.reference.length, lengthCells, velocity: c.flow.inlet_velocity, nu: c.flow.kinematic_viscosity },
    uLatTarget,
  );
  issues.push(...checkStability(mapping));
  const trt = trtRiskIssue(cellReynolds(mapping.uLat, mapping.nuLat));
  if (trt) issues.push(trt);
  const mm = reMismatchIssue(mapping.re, mapping.reEffective);
  if (mm) issues.push(mm);
  if ((c.flow.angle_of_attack_deg ?? 0) !== 0 || (c.flow.sideslip_deg ?? 0) !== 0) {
    issues.push({ severity: "info", path: "solver.wall_boundary", message: "α/β ≠ 0: на стінках труби ввімкнено «freestream» (дальнє поле)." });
  }

  const uClamp = clampInletVelocity(mapping.uLat);
  if (uClamp.issue) issues.push(uClamp.issue);
  issues.push(...lbmAngleIssues(c));

  const [cxm, cym, czm] = modelCenter(c, opts.tunnel);
  const g = c.geometry;
  let obstacle: ObstaclePlan;
  if (g.kind === "sphere") {
    obstacle = { kind: "sphere", cx: cxm / dx, cy: cym / dx, cz: czm / dx, r: g.diameter / 2 / dx };
  } else if (g.kind === "cylinder") {
    const span = Math.min(g.length ?? d.size_z, d.size_z);
    obstacle = {
      kind: "cylinder",
      cx: cxm / dx,
      cy: cym / dx,
      r: g.diameter / 2 / dx,
      z0: (czm - span / 2) / dx,
      z1: (czm + span / 2) / dx,
    };
  } else {
    obstacle = { kind: "geometry", zUp: opts.zUp ?? false, lengthCells, center: [cxm / dx, cym / dx, czm / dx] };
  }

  const config: LbmSolverConfig = {
    nx: d.nx,
    ny: d.ny,
    nz: d.nz,
    nuLattice: mapping.nuLat,
    uInlet: uClamp.uLat,
    angleOfAttackDeg: c.flow.angle_of_attack_deg ?? 0,
    sideslipDeg: c.flow.sideslip_deg ?? 0,
    wallBoundary: wall,
    wallBoundaryY: walls.y,
    wallBoundaryZ: walls.z,
    charLengthCells: lengthCells,
    refAreaCells: c.reference.area / (dx * dx),
    forceReadbackInterval: c.solver?.force_read_interval ?? 100,
    sliceStride: sliceStrideFor(d.nx, d.ny, d.nz),
    sliceFormat: opts.sliceFormat ?? "f32",
    particleCount,
    particleLifetimeSteps: Math.round((1.3 * d.nx) / Math.max(uClamp.uLat, 1e-3)),
    collision: opts.collision ?? "trt",
  };
  const memory = estimateMemory({ nx: d.nx, ny: d.ny, nz: d.nz, sliceStride: config.sliceStride, particles: particleCount });
  return { config, obstacle, mapping, issues, dx, memory };
}

/** `true`, якщо кути α, β підтримує локальне ядро LBM (`|кут| ≤ LBM_MAX_ANGLE_DEG`). */
export function lbmAnglesSupported(alphaDeg: number, betaDeg: number): boolean {
  return [alphaDeg, betaDeg].every((v) => Number.isFinite(v) && Math.abs(v) <= LBM_MAX_ANGLE_DEG);
}

/** Помилки кутів для локального LBM (ширші кути контракт дозволяє лише для сервера). */
function lbmAngleIssues(c: CaseCreate): Issue[] {
  const out: Issue[] = [];
  for (const [k, v] of [["angle_of_attack_deg", c.flow.angle_of_attack_deg ?? 0], ["sideslip_deg", c.flow.sideslip_deg ?? 0]] as const) {
    if (Number.isFinite(v) && Math.abs(v) > LBM_MAX_ANGLE_DEG && Math.abs(v) <= MAX_ANGLE_DEG) {
      out.push({
        severity: "error",
        path: `flow.${k}`,
        message: `Локальне ядро LBM підтримує кути до ±${LBM_MAX_ANGLE_DEG}° (задано ${v.toFixed(0)}°). Зменште кут або розрахуйте кейс на сервері.`,
      });
    }
  }
  return out;
}

/** Тіло на всю ширину труби по z (циліндр/екструзія): задача квазі-2D. */
function isQuasi2D(c: CaseCreate, mesh?: MeshModelInfo | null): boolean {
  const g = c.geometry;
  const zSize = c.domain.size_z;
  if (g.kind === "cylinder") return (g.length ?? zSize) >= zSize * 0.98;
  if (g.kind === "mesh") return !!mesh && mesh.sizeM[2] >= zSize * 0.98;
  return false;
}

export const caseToSolverConfig = (c: CaseCreate, o?: PlanOptions): LbmSolverConfig => caseToSolverPlan(c, o).config;

/** Re для кейсу за опорною довжиною. */
export function caseReynolds(c: CaseCreate): number {
  return reynolds(c.flow.inlet_velocity, c.reference.length, c.flow.kinematic_viscosity);
}

/** Швидкість (м/с) для заданого Re. */
export function velocityForRe(re: number, length: number, nu = AIR_NU): number {
  return (re * nu) / length;
}

export const hasErrors = (issues: Issue[]): boolean => issues.some((i) => i.severity === "error");

/** Підмножина `geometryInfo` ядра, потрібна domain (одиниці моделі). */
export interface RawGeometryInfo {
  size: [number, number, number];
  frontalArea: number;
  closed: boolean;
  openEdges: number;
  nonManifoldEdges: number;
  triangles: number;
}

/** Евристика одиниць моделі: протяжність ≥ 20 -> міліметри, інакше метри. */
export function guessModelLengthM(sizeX: number): number {
  return sizeX >= 20 ? sizeX * 0.001 : sizeX;
}

/** Модель (одиниці моделі) -> метри для заданої довжини `lengthM` вздовж потоку. `scale` — метрів на одиницю моделі. */
export function meshInfoFromGeometry(raw: RawGeometryInfo, lengthM: number): { info: MeshModelInfo; scale: number } {
  const scale = raw.size[0] > 0 ? lengthM / raw.size[0] : 1;
  return {
    scale,
    info: {
      sizeM: [raw.size[0] * scale, raw.size[1] * scale, raw.size[2] * scale],
      frontalAreaM2: raw.frontalArea * scale * scale,
      closed: raw.closed,
      openEdges: raw.openEdges,
      nonManifoldEdges: raw.nonManifoldEdges,
      triangles: raw.triangles,
    },
  };
}

export const DEFAULT_SOLVER: SolverSpec = { backend: "lbm_wasm", max_steps: 20000, force_read_interval: 100, mesh_refinement_level: 3 };

/** Кейс зі зміненими полями `solver` (решта — значення за замовчуванням). */
export function withSolver(c: CaseCreate, patch: Partial<SolverSpec>): CaseCreate {
  return { ...c, solver: { ...DEFAULT_SOLVER, ...c.solver, ...patch } };
}
