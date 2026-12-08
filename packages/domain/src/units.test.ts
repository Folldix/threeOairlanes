import { describe, expect, it } from "vitest";
import {
  MA_MAX,
  MA_WARN,
  TAU_EPS,
  TAU_WARN,
  RE_CELL_TRT_LIMIT,
  U_LAT_MAX,
  cellReynolds,
  checkStability,
  isTrtRisk,
  reMismatchRatio,
  trtRiskIssue,
  deriveFromTau,
  deriveFromULat,
  latticeVelocity,
  machLattice,
  nuLatticeFromTau,
  physicalVelocity,
  reynolds,
  tauFromNuLattice,
} from "./index";

const AIR = { length: 0.05, lengthCells: 30, velocity: 0.03, nu: 1.516e-5 };

describe("Re / Ma", () => {
  it("Re для повітря: D=0.05 м, ν=1.516e-5", () => {
    expect(reynolds(0.03, 0.05, 1.516e-5)).toBeCloseTo(98.944, 2);
    expect(reynolds(1.516, 0.05, 1.516e-5)).toBeCloseTo(5000, 6);
    expect(reynolds(15, 0.05, 1.516e-5)).toBeCloseTo(49472.3, 0);
  });
  it("Re лінійне за U і L, обернене за ν", () => {
    const r = reynolds(2, 0.1, 1e-5);
    expect(reynolds(4, 0.1, 1e-5)).toBeCloseTo(2 * r, 9);
    expect(reynolds(2, 0.2, 1e-5)).toBeCloseTo(2 * r, 9);
    expect(reynolds(2, 0.1, 2e-5)).toBeCloseTo(r / 2, 9);
  });
  it("Ma = u_lat * sqrt(3)", () => {
    expect(machLattice(0)).toBe(0);
    expect(machLattice(0.1)).toBeCloseTo(0.1 * Math.sqrt(3), 12);
    expect(machLattice(1 / Math.sqrt(3))).toBeCloseTo(1, 12);
  });
});

describe("tau <-> nu", () => {
  it("формули", () => {
    expect(tauFromNuLattice(0)).toBe(0.5);
    expect(tauFromNuLattice(1 / 6)).toBeCloseTo(1, 12);
    expect(nuLatticeFromTau(1)).toBeCloseTo(1 / 6, 12);
    expect(nuLatticeFromTau(0.5)).toBe(0);
  });
  it("round-trip", () => {
    for (const tau of [0.5001, 0.51, 0.6, 0.8, 1, 1.7, 3]) {
      expect(tauFromNuLattice(nuLatticeFromTau(tau))).toBeCloseTo(tau, 12);
    }
    for (const nu of [1e-6, 0.01, 0.1, 0.5]) {
      expect(nuLatticeFromTau(tauFromNuLattice(nu))).toBeCloseTo(nu, 12);
    }
  });
});

describe("перерахунок одиниць", () => {
  it("deriveFromULat: dx, dt, nuLat, Re-інваріантність", () => {
    const m = deriveFromULat(AIR, 0.05);
    expect(m.dx).toBeCloseTo(0.05 / 30, 12);
    expect(m.uLat).toBe(0.05);
    // dt = u_lat dx / U
    expect(m.dt).toBeCloseTo((0.05 * m.dx) / 0.03, 12);
    // nu_lat = nu dt / dx^2
    expect(m.nuLat).toBeCloseTo((AIR.nu * m.dt) / (m.dx * m.dx), 12);
    // Re_phys == u_lat * L_cells / nu_lat
    expect(m.re).toBeCloseTo((m.uLat * AIR.lengthCells) / m.nuLat, 8);
    expect(m.ma).toBeCloseTo(0.05 * Math.sqrt(3), 12);
    expect(m.tau).toBeCloseTo(3 * m.nuLat + 0.5, 12);
  });

  it("deriveFromTau: Re-інваріантність і заданий tau", () => {
    const m = deriveFromTau(AIR, 0.6);
    expect(m.tau).toBeCloseTo(0.6, 12);
    expect(m.re).toBeCloseTo((m.uLat * AIR.lengthCells) / m.nuLat, 8);
    expect(m.uLat).toBeCloseTo((AIR.velocity * m.dt) / m.dx, 12);
  });

  it("deriveFromULat і deriveFromTau узгоджені", () => {
    const a = deriveFromULat(AIR, 0.05);
    const b = deriveFromTau(AIR, a.tau);
    expect(b.dt).toBeCloseTo(a.dt, 12);
    expect(b.uLat).toBeCloseTo(a.uLat, 12);
    expect(b.nuLat).toBeCloseTo(a.nuLat, 12);
  });

  it("Re не залежить від вибору u_lat (змінюється лише dt)", () => {
    const a = deriveFromULat(AIR, 0.02);
    const b = deriveFromULat(AIR, 0.08);
    expect(a.re).toBeCloseTo(b.re, 12);
    expect((b.uLat * AIR.lengthCells) / b.nuLat).toBeCloseTo((a.uLat * AIR.lengthCells) / a.nuLat, 8);
    expect(b.dt / a.dt).toBeCloseTo(4, 10);
    expect(b.nuLat / a.nuLat).toBeCloseTo(4, 10);
  });

  it("акустичне масштабування: nu_lat ~ 1/dx (більше комірок -> більший tau, стабільніше)", () => {
    const coarse = deriveFromULat({ ...AIR, lengthCells: 15 }, 0.05);
    const fine = deriveFromULat({ ...AIR, lengthCells: 60 }, 0.05);
    expect(fine.dx).toBeCloseTo(coarse.dx / 4, 12);
    expect(fine.dt).toBeCloseTo(coarse.dt / 4, 12);
    expect(fine.nuLat).toBeCloseTo(coarse.nuLat * 4, 12);
    expect(fine.tau).toBeGreaterThan(coarse.tau);
  });

  it("round-trip швидкості: фіз -> решітка -> фіз", () => {
    const m = deriveFromULat(AIR, 0.05);
    const u = latticeVelocity(AIR.velocity, m.dt, m.dx);
    expect(u).toBeCloseTo(0.05, 12);
    expect(physicalVelocity(u, m.dt, m.dx)).toBeCloseTo(AIR.velocity, 12);
    for (const U of [0.001, 1, 25.5, 340]) {
      expect(physicalVelocity(latticeVelocity(U, m.dt, m.dx), m.dt, m.dx)).toBeCloseTo(U, 9);
    }
  });

  it("round-trip в'язкості: nu -> nu_lat -> nu", () => {
    const m = deriveFromULat(AIR, 0.05);
    const nuBack = (m.nuLat * m.dx * m.dx) / m.dt;
    expect(nuBack).toBeCloseTo(AIR.nu, 15);
  });
});

describe("checkStability", () => {
  const ok = { tau: 0.7, ma: 0.05 * Math.sqrt(3), uLat: 0.05 };
  it("нормальний режим без повідомлень", () => {
    expect(checkStability(ok)).toEqual([]);
  });
  it("константи узгоджені", () => {
    expect(TAU_EPS).toBeGreaterThan(0);
    expect(TAU_WARN).toBeGreaterThan(0.5 + TAU_EPS);
    expect(MA_WARN).toBeLessThan(MA_MAX);
    expect(U_LAT_MAX * Math.sqrt(3)).toBeGreaterThan(MA_MAX);
  });
  it("tau = 0.5 і tau < 0.5 — помилка", () => {
    for (const tau of [0.5, 0.4, 0, -1, 0.5 + TAU_EPS, Number.NaN]) {
      const i = checkStability({ ...ok, tau });
      expect(i.some((x) => x.severity === "error" && x.path === "solver.tau"), `tau=${tau}`).toBe(true);
    }
  });
  it("tau трохи вище 0.5 + eps: лише попередження", () => {
    const i = checkStability({ ...ok, tau: 0.5 + 2 * TAU_EPS });
    expect(i).toHaveLength(1);
    expect(i[0]?.severity).toBe("warning");
    const j = checkStability({ ...ok, tau: 0.505 });
    expect(j.map((x) => x.severity)).toEqual(["warning"]);
  });
  it("tau = TAU_WARN вже без попередження", () => {
    expect(checkStability({ ...ok, tau: TAU_WARN })).toEqual([]);
  });
  it("Ma: попередження між MA_WARN і MA_MAX, помилка вище MA_MAX", () => {
    const w = checkStability({ tau: 0.7, uLat: MA_WARN / Math.sqrt(3) + 0.005, ma: MA_WARN + 0.01 });
    expect(w.map((x) => x.severity)).toEqual(["warning"]);
    const e = checkStability({ tau: 0.7, uLat: 0.1, ma: machLattice(0.1) });
    expect(e.some((x) => x.severity === "error" && x.message.includes("Ma"))).toBe(true);
    const edge = checkStability({ tau: 0.7, uLat: 0.08, ma: MA_MAX });
    expect(edge.every((x) => x.severity !== "error")).toBe(true);
  });
  it("u_lat > U_LAT_MAX — помилка", () => {
    const e = checkStability({ tau: 0.7, uLat: U_LAT_MAX + 0.01, ma: machLattice(U_LAT_MAX + 0.01) });
    expect(e.filter((x) => x.severity === "error").length).toBe(2); // u_lat і Ma
    const atMax = checkStability({ tau: 0.7, uLat: U_LAT_MAX, ma: machLattice(U_LAT_MAX) });
    expect(atMax.filter((x) => x.message.includes("u_lat"))).toHaveLength(0);
  });
  it("реалістичний випадок: надто високий Re для грубої сітки дає tau-попередження", () => {
    const m = deriveFromULat({ length: 0.05, lengthCells: 20, velocity: 15, nu: 1.516e-5 }, 0.05);
    expect(m.re).toBeGreaterThan(4e4);
    expect(m.tau).toBeLessThan(TAU_WARN);
    expect(checkStability(m).some((x) => x.path === "solver.tau")).toBe(true);
  });
});

describe("Re_cell і ризик TRT", () => {
  it("cellReynolds = |u|/nu, поріг 7", () => {
    expect(cellReynolds(0.05, 0.01)).toBeCloseTo(5, 10);
    expect(cellReynolds(-0.07, 0.01)).toBeCloseTo(7, 10);
    expect(cellReynolds(0.05, 0)).toBe(Infinity);
    expect(RE_CELL_TRT_LIMIT).toBe(7);
  });
  it("isTrtRisk: строго більше 7", () => {
    expect(isTrtRisk(7)).toBe(false);
    expect(isTrtRisk(7.01)).toBe(true);
    expect(trtRiskIssue(5)).toBeNull();
    expect(trtRiskIssue(12)?.message).toMatch(/десктоп/);
  });
  it("reMismatchRatio", () => {
    expect(reMismatchRatio(1000, 900)).toBeCloseTo(0.1, 10);
    expect(reMismatchRatio(0, 5)).toBe(0);
  });
});
