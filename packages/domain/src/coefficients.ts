/** Cd = 2 F / (rho U^2 A). */
export function forceCoefficient(force: number, rho: number, velocity: number, area: number): number {
  return (2 * force) / (rho * velocity * velocity * area);
}
export const dragCoefficient = forceCoefficient;
export const liftCoefficient = forceCoefficient;
export const sideCoefficient = forceCoefficient;

/** Те саме в решітці (rho_lat ≈ 1): C = F / (0.5 rho u^2 A_cells) — нормування ядра. */
export function latticeForceCoefficient(force: number, uLat: number, refAreaCells: number, rhoLat = 1): number {
  return (2 * force) / (rhoLat * uLat * uLat * refAreaCells);
}

/** Одиничні вектори вітрових осей у осях труби: drag, lift, side (R = R_y(β)·R_z(α)). */
export function windAxes(alphaDeg: number, betaDeg: number): {
  drag: [number, number, number];
  lift: [number, number, number];
  side: [number, number, number];
} {
  const a = (alphaDeg * Math.PI) / 180;
  const b = (betaDeg * Math.PI) / 180;
  const [sa, ca, sb, cb] = [Math.sin(a), Math.cos(a), Math.sin(b), Math.cos(b)];
  return {
    drag: [cb * ca, sa, -sb * ca],
    lift: [-cb * sa, ca, sb * sa],
    side: [sb, 0, cb],
  };
}

/** Проєкція сили в осях труби на вітрові осі -> (Cd, Cl, Cs) через решіткове нормування. */
export function windAxisCoefficients(
  f: { fx: number; fy: number; fz: number },
  uLat: number,
  refAreaCells: number,
  alphaDeg = 0,
  betaDeg = 0,
): { cd: number; cl: number; cs: number } {
  const w = windAxes(alphaDeg, betaDeg);
  const dot = (v: [number, number, number]) => f.fx * v[0] + f.fy * v[1] + f.fz * v[2];
  return {
    cd: latticeForceCoefficient(dot(w.drag), uLat, refAreaCells),
    cl: latticeForceCoefficient(dot(w.lift), uLat, refAreaCells),
    cs: latticeForceCoefficient(dot(w.side), uLat, refAreaCells),
  };
}

/** Відносна різниця Cd (B відносно A), %: (B - A) / |A| * 100. `null`, якщо A ≈ 0. */
export function cdDifferencePercent(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) < 1e-12) return null;
  return ((b - a) / Math.abs(a)) * 100;
}
