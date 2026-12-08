/** Cd = 2 F / (rho U^2 A). Для 2D: A = L_ref * глибина (1 для питомої сили). */
export function forceCoefficient(force: number, rho: number, velocity: number, area: number): number {
  return (2 * force) / (rho * velocity * velocity * area);
}
export const dragCoefficient = forceCoefficient;
export const liftCoefficient = forceCoefficient;

/** Те саме в решітці (rho_lat ≈ 1): Cd = 2 Fx / (rho u^2 L_cells). */
export function latticeForceCoefficient2D(
  force: number,
  uLat: number,
  lengthCells: number,
  rhoLat = 1,
): number {
  return (2 * force) / (rhoLat * uLat * uLat * lengthCells);
}
