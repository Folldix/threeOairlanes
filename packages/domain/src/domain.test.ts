import { describe, expect, it } from "vitest";
import {
  caseToSolverPlan,
  defaultCylinderCase,
  deriveFromTau,
  deriveFromULat,
  estimateMemory,
  forceCoefficient,
  hasErrors,
  machLattice,
  reynolds,
  validateCase,
} from "./index";

describe("units", () => {
  it("Re and Ma", () => {
    expect(reynolds(1, 0.1, 1e-5)).toBeCloseTo(1e4);
    expect(machLattice(0.1)).toBeCloseTo(0.17320508);
  });
  it("deriveFromULat keeps Re invariant", () => {
    const i = { length: 0.05, lengthCells: 30, velocity: 0.03, nu: 1.516e-5 };
    const m = deriveFromULat(i, 0.05);
    expect(m.nuLat).toBeCloseTo((m.uLat * 30) / m.re, 10);
    expect(m.tau).toBeCloseTo(3 * m.nuLat + 0.5);
  });
  it("deriveFromTau round trip", () => {
    const m = deriveFromTau({ length: 1, lengthCells: 100, velocity: 1, nu: 1e-3 }, 0.6);
    expect(m.tau).toBeCloseTo(0.6);
    expect(m.nuLat * 3 + 0.5).toBeCloseTo(0.6);
  });
});

describe("case", () => {
  it("default case is valid and plan is sane", () => {
    const c = defaultCylinderCase();
    expect(hasErrors(validateCase(c))).toBe(false);
    const p = caseToSolverPlan(c);
    expect(p.config.cylinder?.r).toBeCloseTo(15);
    expect(p.config.charLengthCells).toBeCloseTo(30);
    expect(p.mapping.re).toBeCloseTo(99.0, 0);
    expect(p.mapping.tau).toBeGreaterThan(0.51);
  });
  it("rejects non-square cells", () => {
    const c = defaultCylinderCase();
    c.domain.ny = 100;
    expect(hasErrors(validateCase(c))).toBe(true);
  });
});

describe("memory and coefficients", () => {
  it("D2Q9 memory", () => {
    const m = estimateMemory({ nx: 100, ny: 100 });
    expect(m.distributionBytes).toBe(2 * 9 * 4 * 10000);
  });
  it("Cd", () => {
    expect(forceCoefficient(1, 1, 1, 2)).toBe(1);
  });
});
