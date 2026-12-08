import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { describe, expect, it } from "vitest";
import {
  caseReynolds,
  caseToSolverConfig,
  caseToSolverPlan,
  defaultCylinderCase,
  hasErrors,
  sliceStrideFor,
  validateCase,
} from "./index";

const mk = (f?: (c: CaseCreate) => void): CaseCreate => {
  const c = (JSON.parse(JSON.stringify(defaultCylinderCase())) as CaseCreate);
  f?.(c);
  return c;
};
const paths = (c: CaseCreate, sev: "error" | "warning" = "error") =>
  validateCase(c)
    .filter((i) => i.severity === sev)
    .map((i) => i.path);

describe("validateCase", () => {
  it("типовий кейс без помилок і попереджень", () => {
    expect(validateCase(defaultCylinderCase())).toEqual([]);
  });
  it("нескінченні/нульові/від'ємні розміри", () => {
    expect(paths(mk((c) => (c.domain.size_x = 0)))).toContain("domain.size_x");
    expect(paths(mk((c) => (c.domain.size_y = -1)))).toContain("domain.size_y");
    expect(paths(mk((c) => (c.domain.size_z = Number.NaN)))).toContain("domain.size_z");
    expect(paths(mk((c) => (c.domain.size_x = Infinity)))).toContain("domain.size_x");
  });
  it("нецілі/завеликі/малі nx, ny", () => {
    expect(paths(mk((c) => (c.domain.nx = 600.5)))).toContain("domain.nx");
    expect(paths(mk((c) => (c.domain.nx = 5000)))).toContain("domain.nx");
    expect(paths(mk((c) => (c.domain.nx = 3)))).toContain("domain.nx");
    expect(paths(mk((c) => (c.domain.ny = 2)))).toContain("domain.ny");
  });
  it("2D вимагає nz = 1", () => {
    expect(paths(mk((c) => (c.domain.nz = 4)))).toContain("domain.nz");
  });
  it("непозитивні параметри потоку та опорні величини", () => {
    expect(paths(mk((c) => (c.flow.inlet_velocity = 0)))).toContain("flow.inlet_velocity");
    expect(paths(mk((c) => (c.flow.inlet_velocity = -3)))).toContain("flow.inlet_velocity");
    expect(paths(mk((c) => (c.flow.kinematic_viscosity = 0)))).toContain("flow.kinematic_viscosity");
    expect(paths(mk((c) => (c.flow.density = -1)))).toContain("flow.density");
    expect(paths(mk((c) => (c.reference.length = 0)))).toContain("reference.length");
    expect(paths(mk((c) => (c.reference.area = 0)))).toContain("reference.area");
  });
  it("K < 1", () => {
    expect(paths(mk((c) => c.solver && (c.solver.force_read_interval = 0)))).toContain("solver.force_read_interval");
  });
  it("неквадратні комірки", () => {
    expect(paths(mk((c) => (c.domain.ny = 100)))).toContain("domain.ny");
    // у межах 2 % допускається
    expect(paths(mk((c) => (c.domain.ny = 241)))).not.toContain("domain.ny");
  });
  it("сітки та сфера не підтримуються", () => {
    expect(paths(mk((c) => (c.geometry = { kind: "sphere", diameter: 0.05, center: [0.25, 0.2, 0] } as CaseCreate["geometry"])))).toContain("geometry");
    expect(paths(mk((c) => (c.geometry = { kind: "mesh" } as unknown as CaseCreate["geometry"])))).toContain("geometry");
  });
  it("циліндр: діаметр, межі X/Y, блокування, роздільність", () => {
    expect(paths(mk((c) => c.geometry.kind === "cylinder" && (c.geometry.diameter = 0)))).toContain("geometry.diameter");
    // торкається входу
    expect(paths(mk((c) => c.geometry.kind === "cylinder" && (c.geometry.center = [0.02, 0.2, 0])))).toContain("geometry.center");
    // торкається виходу
    expect(paths(mk((c) => c.geometry.kind === "cylinder" && (c.geometry.center = [0.99, 0.2, 0])))).toContain("geometry.center");
    // виходить по Y
    expect(paths(mk((c) => c.geometry.kind === "cylinder" && (c.geometry.center = [0.5, 0.01, 0])))).toContain("geometry.center");
    // блокування > 25 %
    const blk = mk((c) => {
      if (c.geometry.kind === "cylinder") c.geometry.diameter = 0.12;
    });
    expect(paths(blk, "warning")).toContain("geometry.diameter");
    // мало комірок на D
    const coarse = mk((c) => {
      if (c.geometry.kind === "cylinder") c.geometry.diameter = 0.01;
    });
    expect(validateCase(coarse).some((i) => i.severity === "warning" && i.message.includes("комірок"))).toBe(true);
  });
  it("попередження про пам'ять > 1 ГіБ", () => {
    const big = mk((c) => {
      c.domain.nx = 4096;
      c.domain.ny = 4096;
      c.domain.size_x = 4.096;
      c.domain.size_y = 4.096;
      if (c.geometry.kind === "cylinder") c.geometry.center = [1, 2, 0];
      c.reference.length = 0.5;
    });
    expect(paths(big, "warning")).toContain("domain.nx");
  });
  it("hasErrors розрізняє error і warning", () => {
    expect(hasErrors([])).toBe(false);
    expect(hasErrors([{ severity: "warning", path: "x", message: "m" }])).toBe(false);
    expect(hasErrors([{ severity: "error", path: "x", message: "m" }])).toBe(true);
  });
});

describe("caseToSolverConfig / Plan", () => {
  const c = defaultCylinderCase();
  const cfg = caseToSolverConfig(c);

  it("циліндр у комірках", () => {
    const dx = 1.0 / 600;
    expect(cfg.cylinder).toBeDefined();
    expect(cfg.cylinder?.cx).toBeCloseTo(0.25 / dx, 9); // 150
    expect(cfg.cylinder?.cy).toBeCloseTo(0.2015 / dx, 9);
    expect(cfg.cylinder?.r).toBeCloseTo(15, 9);
    expect(cfg.charLengthCells).toBeCloseTo(30, 9);
  });
  it("перешкода не торкається x=0 та x=nx-1", () => {
    const cy = cfg.cylinder;
    if (!cy) throw new Error("no cylinder");
    expect(cy.cx - cy.r).toBeGreaterThanOrEqual(1);
    expect(cy.cx + cy.r).toBeLessThan(cfg.nx - 1);
    expect(cy.cy - cy.r).toBeGreaterThan(0);
    expect(cy.cy + cy.r).toBeLessThan(cfg.ny);
  });
  it("решіткові параметри узгоджені з Re і tau", () => {
    expect(cfg.nx).toBe(600);
    expect(cfg.ny).toBe(240);
    expect(cfg.uInlet).toBeCloseTo(0.05, 12);
    expect(cfg.forceReadbackInterval).toBe(100);
    expect(cfg.collision).toBe("trt");
    expect(cfg.yBoundary).toBe("freeSlip");
    const re = (cfg.uInlet * cfg.charLengthCells) / cfg.nuLattice;
    expect(re).toBeCloseTo(caseReynolds(c), 6);
  });
  it("targetULat і collision з опцій", () => {
    const p = caseToSolverPlan(c, { targetULat: 0.03, collision: "bgk" });
    expect(p.config.uInlet).toBe(0.03);
    expect(p.config.collision).toBe("bgk");
    expect(p.mapping.re).toBeCloseTo((0.03 * 30) / p.config.nuLattice, 6);
  });
  it("plan містить issues валідації та стабільності", () => {
    const p = caseToSolverPlan(mk((c2) => (c2.flow.inlet_velocity = 15)));
    // Re ~ 5e4 на 30 комірках: tau -> 0.5
    expect(p.issues.some((i) => i.path === "solver.tau")).toBe(true);
    const bad = caseToSolverPlan(mk((c2) => (c2.domain.ny = 100)));
    expect(hasErrors(bad.issues)).toBe(true);
  });
  it("K береться з solver.force_read_interval", () => {
    expect(caseToSolverConfig(mk((c2) => c2.solver && (c2.solver.force_read_interval = 25))).forceReadbackInterval).toBe(25);
  });
  it("caseReynolds", () => {
    expect(caseReynolds(c)).toBeCloseTo((0.03 * 0.05) / 1.516e-5, 9);
  });
  it("sliceStrideFor: ceil(nx/1024)", () => {
    expect(sliceStrideFor(1)).toBe(1);
    expect(sliceStrideFor(1024)).toBe(1);
    expect(sliceStrideFor(1025)).toBe(2);
    expect(sliceStrideFor(4096)).toBe(4);
  });
});
