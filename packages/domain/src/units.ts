// Перерахунок фізичних <-> решіткових одиниць (LBM, c_s^2 = 1/3). Чистий TS.

export const CS2 = 1 / 3;
/** Нижня межа tau: при tau <= 0.5 + eps в'язкість нульова/від'ємна. */
export const TAU_EPS = 1e-4;
/** tau нижче цього значення — ризик нестабільності (попередження). */
export const TAU_WARN = 0.51;
export const MA_WARN = 0.1;
export const MA_MAX = 0.15;
/** Максимум решіткової швидкості, який приймає ядро. */
export const U_LAT_MAX = 0.2;

export function reynolds(velocity: number, length: number, nu: number): number {
  return (velocity * length) / nu;
}

/** Ma = u_lat / c_s = u_lat * sqrt(3). */
export function machLattice(uLat: number): number {
  return uLat * Math.sqrt(3);
}

export const tauFromNuLattice = (nuLat: number): number => 3 * nuLat + 0.5;
export const nuLatticeFromTau = (tau: number): number => (tau - 0.5) / 3;

export interface LatticeMapping {
  /** Крок решітки, м. */
  dx: number;
  /** Часовий крок, с. */
  dt: number;
  /** Решіткова швидкість набігаючого потоку. */
  uLat: number;
  nuLat: number;
  tau: number;
  re: number;
  ma: number;
}

export interface DeriveInput {
  /** Характерна довжина, м. */
  length: number;
  /** Кількість комірок на характерній довжині. */
  lengthCells: number;
  /** Фізична швидкість, м/с. */
  velocity: number;
  /** Кінематична в'язкість, м^2/с. */
  nu: number;
}

function finish(dx: number, dt: number, uLat: number, nuLat: number, i: DeriveInput): LatticeMapping {
  return {
    dx,
    dt,
    uLat,
    nuLat,
    tau: tauFromNuLattice(nuLat),
    re: reynolds(i.velocity, i.length, i.nu),
    ma: machLattice(uLat),
  };
}

/** dt обирається так, щоб U_phys відповідала цільовій u_lat. nu_lat = nu*dt/dx^2. */
export function deriveFromULat(i: DeriveInput, uLat: number): LatticeMapping {
  const dx = i.length / i.lengthCells;
  const dt = (uLat * dx) / i.velocity;
  return finish(dx, dt, uLat, (i.nu * dt) / (dx * dx), i);
}

/** dt обирається так, щоб отримати задане tau; u_lat випливає. */
export function deriveFromTau(i: DeriveInput, tau: number): LatticeMapping {
  const dx = i.length / i.lengthCells;
  const nuLat = nuLatticeFromTau(tau);
  const dt = (nuLat * dx * dx) / i.nu;
  return finish(dx, dt, (i.velocity * dt) / dx, nuLat, i);
}

/** Решіткова швидкість для фізичної U при вже зафіксованих dt, dx. */
export function latticeVelocity(velocity: number, dt: number, dx: number): number {
  return (velocity * dt) / dx;
}

export function physicalVelocity(uLat: number, dt: number, dx: number): number {
  return (uLat * dx) / dt;
}

/** Мінімальне tau, яке дозволяє планувач (нижче в'язкість підіймається; Re стає «ефективним»). */
export const TAU_MIN_SIM = TAU_WARN;
/** Допустиме відносне відхилення ефективного Re від фізичного без попередження. */
export const RE_MISMATCH_TOL = 0.02;

/** Поріг коміркового Re, вище якого TRT-колізія ризикує втратити стабільність (збігається з ядром). */
export const RE_CELL_TRT_LIMIT = 7;

/** Коміркове число Рейнольдса `Re_cell = |u|/ν` у решітці (u, ν — решіткові одиниці). */
export function cellReynolds(uLat: number, nuLat: number): number {
  if (!(nuLat > 0) || !Number.isFinite(uLat)) return Infinity;
  return Math.abs(uLat) / nuLat;
}

/** `true`, якщо `Re_cell` перевищує поріг TRT (строго більше). */
export function isTrtRisk(reCell: number, limit = RE_CELL_TRT_LIMIT): boolean {
  return reCell > limit;
}

/** Відносне відхилення ефективного Re від фізичного (0 — збігаються). */
export function reMismatchRatio(rePhysical: number, reEffective: number): number {
  if (!(rePhysical > 0) || !Number.isFinite(reEffective)) return 0;
  return Math.abs(reEffective - rePhysical) / rePhysical;
}

/** Попередження про ризик TRT (або `null`). */
export function trtRiskIssue(reCell: number): Issue | null {
  if (!isTrtRisk(reCell)) return null;
  return {
    severity: "warning",
    path: "solver.re_cell",
    message:
      `Коміркове Re = ${reCell.toFixed(1)} > ${RE_CELL_TRT_LIMIT}: ризик нестабільності TRT. ` +
      `Збільште роздільність сітки, зменште швидкість або відкрийте кейс у десктопі.`,
  };
}

/** Решіткове Re = u_lat * L_cells / nu_lat. */
export function latticeReynolds(uLat: number, lengthCells: number, nuLat: number): number {
  return (uLat * lengthCells) / nuLat;
}

export interface EffectiveMapping extends LatticeMapping {
  /** Решіткове (ефективне) Re. */
  reEffective: number;
  /** В'язкість підняли через обмеження tau >= TAU_MIN_SIM. */
  viscosityClamped: boolean;
  lengthCells: number;
}

/**
 * Відображення з обмеженням в'язкості: якщо фізичне nu_lat дає tau < TAU_MIN_SIM, nu_lat піднімається,
 * а ефективне Re = u_lat*L/nu_lat стає меншим за фізичне.
 */
export function deriveEffective(i: DeriveInput, uLat: number): EffectiveMapping {
  const raw = deriveFromULat(i, uLat);
  const nuMin = nuLatticeFromTau(TAU_MIN_SIM);
  const clamped = raw.nuLat < nuMin;
  const nuLat = clamped ? nuMin : raw.nuLat;
  return {
    ...raw,
    nuLat,
    tau: tauFromNuLattice(nuLat),
    reEffective: latticeReynolds(uLat, i.lengthCells, nuLat),
    viscosityClamped: clamped,
    lengthCells: i.lengthCells,
  };
}

/** Попередження про невідповідність ефективного Re фізичному (або `null`). */
export function reMismatchIssue(rePhysical: number, reEffective: number, tol = RE_MISMATCH_TOL): Issue | null {
  if (!(rePhysical > 0) || !Number.isFinite(reEffective)) return null;
  const rel = Math.abs(reEffective - rePhysical) / rePhysical;
  if (rel <= tol) return null;
  return {
    severity: "warning",
    path: "flow.reynolds",
    message:
      `Ефективне Re = ${reEffective.toFixed(0)} ≠ фізичному Re = ${rePhysical.toFixed(0)}: ` +
      `через обмеження Ma/τ (τ ≥ ${TAU_MIN_SIM}) в'язкість у решітці піднято. ` +
      `Збільште роздільність, зменште Re або перерахуйте на сервері (OpenFOAM).`,
  };
}

/** Результат обмеження швидкості потоку до діапазону ядра (без «тихого» clamp: повертає issue). */
export function clampInletVelocity(uLat: number): { uLat: number; clamped: boolean; issue: Issue | null } {
  const u = Math.min(Math.max(uLat, 0), U_LAT_MAX);
  if (u === uLat) return { uLat: u, clamped: false, issue: null };
  return {
    uLat: u,
    clamped: true,
    issue: {
      severity: "warning",
      path: "flow.inlet_velocity",
      message: `Швидкість обмежено ядром: u_lat ${uLat.toFixed(3)} → ${u.toFixed(3)} (макс. ${U_LAT_MAX}). Фактичне Re менше за задане.`,
    },
  };
}

export type IssueSeverity = "error" | "warning" | "info";
export interface Issue {
  severity: IssueSeverity;
  /** Шлях поля, напр. `domain.nx`. */
  path: string;
  message: string;
}

export function checkStability(m: Pick<LatticeMapping, "tau" | "ma" | "uLat">): Issue[] {
  const out: Issue[] = [];
  if (!(m.tau > 0.5 + TAU_EPS)) {
    out.push({
      severity: "error",
      path: "solver.tau",
      message: `tau = ${m.tau.toFixed(5)} ≤ 0.5: в'язкість у решітці нульова. Збільште роздільність або зменште Re.`,
    });
  } else if (m.tau < TAU_WARN) {
    out.push({
      severity: "warning",
      path: "solver.tau",
      message: `tau = ${m.tau.toFixed(4)} близько до 0.5: потік недорозв'язаний, можлива нестабільність (Re завеликий для цієї сітки).`,
    });
  }
  if (m.uLat > U_LAT_MAX) {
    out.push({
      severity: "error",
      path: "flow.inlet_velocity",
      message: `u_lat = ${m.uLat.toFixed(3)} перевищує ${U_LAT_MAX}: швидкість недосяжна при поточному кроці часу.`,
    });
  }
  if (m.ma > MA_MAX) {
    out.push({
      severity: "error",
      path: "flow.inlet_velocity",
      message: `Ma = ${m.ma.toFixed(3)} > ${MA_MAX}: слабкостисливе наближення LBM порушене.`,
    });
  } else if (m.ma > MA_WARN) {
    out.push({
      severity: "warning",
      path: "flow.inlet_velocity",
      message: `Ma = ${m.ma.toFixed(3)} > ${MA_WARN}: похибка стисливості зростає.`,
    });
  }
  return out;
}
