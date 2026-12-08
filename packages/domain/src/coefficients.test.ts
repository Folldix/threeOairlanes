import { describe, expect, it } from "vitest";
import {
  dragCoefficient,
  forceCoefficient,
  latticeForceCoefficient2D,
  liftCoefficient,
} from "./index";

describe("коефіцієнти сил", () => {
  it("Cd = 2F/(rho U^2 A)", () => {
    expect(forceCoefficient(1, 1, 1, 2)).toBe(1);
    // повітря: F = 0.5 rho U^2 A Cd з Cd = 1.2
    const rho = 1.204;
    const U = 10;
    const A = 0.05 * 0.01;
    const F = 0.5 * rho * U * U * A * 1.2;
    expect(dragCoefficient(F, rho, U, A)).toBeCloseTo(1.2, 12);
    expect(liftCoefficient(-F, rho, U, A)).toBeCloseTo(-1.2, 12);
  });
  it("лінійність за F, квадратична за U", () => {
    const c = forceCoefficient(3, 1.2, 5, 0.1);
    expect(forceCoefficient(6, 1.2, 5, 0.1)).toBeCloseTo(2 * c, 12);
    expect(forceCoefficient(3, 1.2, 10, 0.1)).toBeCloseTo(c / 4, 12);
    expect(forceCoefficient(0, 1.2, 5, 0.1)).toBe(0);
  });
  it("решіткова форма збігається з нормуванням ядра (0.5 u^2 L)", () => {
    const u = 0.05;
    const L = 20;
    const F = 0.0125;
    const norm = 0.5 * u * u * L; // як у Simulation::poll_stats
    expect(latticeForceCoefficient2D(F, u, L)).toBeCloseTo(F / norm, 12);
    expect(latticeForceCoefficient2D(F, u, L)).toBeCloseTo(forceCoefficient(F, 1, u, L), 12);
    expect(latticeForceCoefficient2D(F, u, L, 1.1)).toBeCloseTo(latticeForceCoefficient2D(F, u, L) / 1.1, 12);
  });
  it("інваріантність Cd при перерахунку фіз <-> решітка", () => {
    // 2D, сила на одиницю глибини: F' = F_lat * rho * (dx/dt)^2 * dx
    const dx = 0.05 / 30;
    const uPhys = 0.03;
    const uLat = 0.05;
    const dt = (uLat * dx) / uPhys;
    const rho = 1.204;
    const L = 0.05;
    const cdLat = 2.1;
    const fLat = 0.5 * uLat * uLat * (L / dx) * cdLat;
    const fPhys = (fLat * rho * dx * dx * dx) / (dt * dt); // Н/м
    expect(forceCoefficient(fPhys, rho, uPhys, L)).toBeCloseTo(cdLat, 10);
  });
});
