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

export type IssueSeverity = "error" | "warning";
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
