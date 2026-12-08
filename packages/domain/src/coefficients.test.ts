import { describe, expect, it } from "vitest";
import {
  cdDifferencePercent,
  dragCoefficient,
  forceCoefficient,
  latticeForceCoefficient,
  liftCoefficient,
  windAxes,
  windAxisCoefficients,
} from "./index";

describe("коефіцієнти сил", () => {
  it("Cd = 2F/(rho U^2 A)", () => {
    expect(forceCoefficient(1, 1, 1, 2)).toBe(1);
    const rho = 1.204;
    const U = 10;
    const A = 0.05 * 0.01;
    const F = 0.5 * rho * U * U * A * 1.2;
    expect(dragCoefficient(F, rho, U, A)).toBeCloseTo(1.2, 12);
    expect(liftCoefficient(-F, rho, U, A)).toBeCloseTo(-1.2, 12);
  });
  it("решіткова форма збігається з нормуванням ядра (0.5 u^2 A)", () => {
    const u = 0.05;
    const A = 450;
    const F = 0.0125;
    expect(latticeForceCoefficient(F, u, A)).toBeCloseTo(F / (0.5 * u * u * A), 12);
    expect(latticeForceCoefficient(F, u, A, 1.1)).toBeCloseTo(latticeForceCoefficient(F, u, A) / 1.1, 12);
  });
  it("інваріантність Cd при перерахунку фіз <-> решітка (3D)", () => {
    const dx = 0.05 / 24;
    const uPhys = 0.03;
    const uLat = 0.05;
    const dt = (uLat * dx) / uPhys;
    const rho = 1.204;
    const A = Math.PI * 0.025 ** 2;
    const AL = A / (dx * dx);
    const cdLat = 1.1;
    const fLat = 0.5 * uLat * uLat * AL * cdLat;
    const fPhys = (fLat * rho * dx ** 4) / (dt * dt); // кг·м/с²
    expect(forceCoefficient(fPhys, rho, uPhys, A)).toBeCloseTo(cdLat, 9);
  });
  it("вітрові осі ортонормовані; α=β=0 -> (x, y, z)", () => {
    const w0 = windAxes(0, 0);
    expect(w0.drag).toEqual([1, 0, -0]);
    const w = windAxes(12, -7);
    const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
    expect(dot(w.drag, w.drag)).toBeCloseTo(1, 12);
    expect(dot(w.drag, w.lift)).toBeCloseTo(0, 12);
    expect(dot(w.drag, w.side)).toBeCloseTo(0, 12);
    expect(dot(w.lift, w.side)).toBeCloseTo(0, 12);
  });
  it("Cd/Cl/Cs з сили в осях труби", () => {
    const r = windAxisCoefficients({ fx: 0.01, fy: 0.02, fz: 0 }, 0.05, 100, 0, 0);
    expect(r.cd).toBeCloseTo(latticeForceCoefficient(0.01, 0.05, 100), 12);
    expect(r.cl).toBeCloseTo(latticeForceCoefficient(0.02, 0.05, 100), 12);
    expect(r.cs).toBeCloseTo(0, 12);
  });
  it("різниця Cd, %", () => {
    expect(cdDifferencePercent(1, 1.1)).toBeCloseTo(10, 10);
    expect(cdDifferencePercent(0, 1)).toBeNull();
  });
});
