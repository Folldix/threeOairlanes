import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { describe, expect, it } from "vitest";
import {
  caseReynolds,
  caseToSolverConfig,
  caseToSolverPlan,
  cylinderCase,
  defaultCase,
  hasErrors,
  meshCase,
  sliceStrideFor,
  sphereCase,
  validateCase,
  velocityForRe,
  wallBoundaryFor,
  type MeshModelInfo,
} from "./index";

const mk = (f?: (c: CaseCreate) => void): CaseCreate => {
  const c = JSON.parse(JSON.stringify(defaultCase())) as CaseCreate;
  f?.(c);
  return c;
};
const paths = (c: CaseCreate, sev: "error" | "warning" = "error") =>
  validateCase(c)
    .filter((i) => i.severity === sev)
    .map((i) => i.path);

describe("validateCase (3D)", () => {
  it("типовий кейс (сфера) без помилок і попереджень", () => {
    expect(validateCase(defaultCase())).toEqual([]);
  });
  it("нульові/від'ємні/NaN розміри", () => {
    expect(paths(mk((c) => (c.domain.size_x = 0)))).toContain("domain.size_x");
    expect(paths(mk((c) => (c.domain.size_z = -1)))).toContain("domain.size_z");
    expect(paths(mk((c) => (c.domain.size_y = Number.NaN)))).toContain("domain.size_y");
  });
  it("розміри сітки: нецілі, завеликі, малі", () => {
    expect(paths(mk((c) => (c.domain.nx = 600.5)))).toContain("domain.nx");
    expect(paths(mk((c) => (c.domain.nx = 5000)))).toContain("domain.nx");
    expect(paths(mk((c) => (c.domain.nz = 2)))).toContain("domain.nz");
  });
  it("кубічність комірок", () => {
    expect(paths(mk((c) => (c.domain.ny = c.domain.ny + 10)))).toContain("domain.ny");
  });
  it("α, β поза ±90° — помилка; α ≠ 0 вимагає freestream", () => {
    expect(paths(mk((c) => (c.flow.angle_of_attack_deg = 120)))).toContain("flow.angle_of_attack_deg");
    const c = mk((x) => (x.flow.angle_of_attack_deg = 5));
    expect(validateCase(c, { wallBoundary: "freeSlip" }).some((i) => i.path === "solver.wall_boundary")).toBe(true);
    expect(validateCase(c, { wallBoundary: "freestream" }).some((i) => i.path === "solver.wall_boundary")).toBe(false);
    expect(wallBoundaryFor(c)).toBe("freestream");
    expect(wallBoundaryFor(mk())).toBe("freeSlip");
  });
  it("непозитивні параметри потоку", () => {
    expect(paths(mk((c) => (c.flow.inlet_velocity = 0)))).toContain("flow.inlet_velocity");
    expect(paths(mk((c) => (c.flow.kinematic_viscosity = 0)))).toContain("flow.kinematic_viscosity");
    expect(paths(mk((c) => (c.reference.area = 0)))).toContain("reference.area");
  });
  it("модель торкається входу/виходу, виходить за межі", () => {
    expect(paths(mk((c) => c.geometry.kind === "sphere" && (c.geometry.center = [0.02, 0.1, 0.1])))).toContain("geometry.center");
    expect(paths(mk((c) => c.geometry.kind === "sphere" && (c.geometry.center = [0.3, 0.01, 0.1])))).toContain("geometry.center");
  });
  it("мало комірок на D — попередження", () => {
    const coarse = mk((c) => c.geometry.kind === "sphere" && (c.geometry.diameter = 0.01));
    expect(validateCase(coarse).some((i) => i.severity === "warning" && i.message.includes("комірок"))).toBe(true);
  });
  it("ліміт пристрою -> помилка", () => {
    const c = defaultCase();
    expect(validateCase(c, { maxCells: 1000 }).some((i) => i.severity === "error" && i.path === "domain.nx")).toBe(true);
    expect(validateCase(c, { maxCells: 1e9 })).toEqual([]);
  });
  it("mesh без моделі — помилка; незамкнена — попередження", () => {
    const info: MeshModelInfo = { sizeM: [0.1, 0.02, 0.15], frontalAreaM2: 0.003, closed: true, openEdges: 0, nonManifoldEdges: 0, triangles: 100 };
    const m = meshCase({ name: "m", scale: 1, info, velocity: 0.3 });
    expect(validateCase(m).some((i) => i.path === "geometry" && i.severity === "error")).toBe(true);
    expect(validateCase(m, { mesh: info })).toEqual([]);
    const open = validateCase(m, { mesh: { ...info, closed: false, openEdges: 4 } });
    expect(open.some((i) => i.severity === "warning" && i.path === "geometry")).toBe(true);
  });
  it("hasErrors розрізняє error/warning/info", () => {
    expect(hasErrors([{ severity: "info", path: "x", message: "m" }])).toBe(false);
    expect(hasErrors([{ severity: "warning", path: "x", message: "m" }])).toBe(false);
    expect(hasErrors([{ severity: "error", path: "x", message: "m" }])).toBe(true);
  });
});

describe("caseToSolverPlan", () => {
  const c = defaultCase();
  const p = caseToSolverPlan(c);
  const cfg = p.config;

  it("сфера в комірках, центр за конвенцією", () => {
    expect(p.obstacle.kind).toBe("sphere");
    if (p.obstacle.kind !== "sphere") return;
    expect(p.obstacle.r * 2).toBeCloseTo(24, 6);
    expect(p.obstacle.cy).toBeCloseTo(cfg.ny / 2, 6);
    expect(p.obstacle.cz).toBeCloseTo(cfg.nz / 2, 6);
    expect(p.obstacle.cx - p.obstacle.r).toBeGreaterThanOrEqual(1);
    expect(p.obstacle.cx + p.obstacle.r).toBeLessThan(cfg.nx - 1);
  });
  it("char L та площа в комірках; Re збігається за відсутності обмежень", () => {
    expect(cfg.charLengthCells).toBeCloseTo(24, 6);
    expect(cfg.refAreaCells).toBeCloseTo(Math.PI * 144, 4);
    expect((cfg.uInlet * cfg.charLengthCells) / cfg.nuLattice).toBeCloseTo(caseReynolds(c), 6);
    expect(p.mapping.viscosityClamped).toBe(false);
    expect(cfg.wallBoundary).toBe("freeSlip");
    expect(cfg.forceReadbackInterval).toBe(100);
  });
  it("високий Re: в'язкість піднято, ефективне Re ≠ фізичному -> попередження", () => {
    const hi = caseToSolverPlan(mk((x) => (x.flow.inlet_velocity = 20)));
    expect(hi.mapping.viscosityClamped).toBe(true);
    expect(hi.mapping.reEffective).toBeLessThan(hi.mapping.re);
    expect(hi.issues.some((i) => i.path === "flow.reynolds")).toBe(true);
    expect(hi.config.nuLattice).toBeGreaterThan(0.003);
  });
  it("α ≠ 0 -> freestream і кути у конфігу", () => {
    const a = caseToSolverConfig(mk((x) => ((x.flow.angle_of_attack_deg = 8), (x.flow.sideslip_deg = -3))));
    expect(a.wallBoundary).toBe("freestream");
    expect(a.angleOfAttackDeg).toBe(8);
    expect(a.sideslipDeg).toBe(-3);
  });
  it("стінки y/z: α -> y, β -> z; квазі-2D циліндр -> z periodic", () => {
    const base = caseToSolverConfig(mk());
    expect([base.wallBoundaryY, base.wallBoundaryZ]).toEqual(["freeSlip", "freeSlip"]);
    const a = caseToSolverConfig(mk((x) => (x.flow.angle_of_attack_deg = 5)));
    expect([a.wallBoundaryY, a.wallBoundaryZ]).toEqual(["freestream", "freeSlip"]);
    const b = caseToSolverConfig(mk((x) => (x.flow.sideslip_deg = 5)));
    expect([b.wallBoundaryY, b.wallBoundaryZ]).toEqual(["freeSlip", "freestream"]);
    const cy = caseToSolverConfig(cylinderCase({ diameter: 0.05, velocity: velocityForRe(100, 0.05) }));
    expect([cy.wallBoundaryY, cy.wallBoundaryZ]).toEqual(["freeSlip", "periodic"]);
    const cyB = cylinderCase({ diameter: 0.05, velocity: velocityForRe(100, 0.05) });
    cyB.flow.sideslip_deg = 3;
    expect(caseToSolverConfig(cyB).wallBoundaryZ).toBe("freestream");
  });
  it("великий U -> Re_cell > 7 дає попередження solver.re_cell", () => {
    const hi = caseToSolverPlan(mk((x) => (x.flow.inlet_velocity = 20)));
    expect(hi.issues.some((i) => i.path === "solver.re_cell")).toBe(true);
    expect(caseToSolverPlan(mk()).issues.some((i) => i.path === "solver.re_cell")).toBe(false);
  });
  it("циліндр: екструзія на всю ширину по z", () => {
    const cy = cylinderCase({ diameter: 0.05, velocity: velocityForRe(100, 0.05) });
    const pl = caseToSolverPlan(cy);
    expect(pl.obstacle.kind).toBe("cylinder");
    if (pl.obstacle.kind !== "cylinder") return;
    expect(pl.obstacle.z0).toBeCloseTo(0, 6);
    expect(pl.obstacle.z1).toBeCloseTo(pl.config.nz, 6);
  });
  it("mesh: geometry-перешкода з lengthCells і zUp", () => {
    const info: MeshModelInfo = { sizeM: [0.1, 0.02, 0.15], frontalAreaM2: 0.003, closed: true, openEdges: 0, nonManifoldEdges: 0, triangles: 100 };
    const pl = caseToSolverPlan(meshCase({ name: "m", scale: 1, info, velocity: 0.3 }), { zUp: true, mesh: info });
    expect(pl.obstacle).toMatchObject({ kind: "geometry", zUp: true });
    if (pl.obstacle.kind === "geometry") expect(pl.obstacle.lengthCells).toBeCloseTo(24, 6);
  });
  it("targetULat і collision з опцій; uLat поза діапазоном -> issue, не тиха зміна", () => {
    const q = caseToSolverPlan(c, { targetULat: 0.03, collision: "bgk" });
    expect(q.config.uInlet).toBe(0.03);
    expect(q.config.collision).toBe("bgk");
    const over = caseToSolverPlan(c, { targetULat: 0.3 });
    expect(over.config.uInlet).toBe(0.2);
    expect(over.issues.some((i) => i.path === "flow.inlet_velocity" && i.severity === "warning")).toBe(true);
  });
  it("sliceStrideFor", () => {
    expect(sliceStrideFor(1024)).toBe(1);
    expect(sliceStrideFor(1025)).toBe(2);
    expect(sliceStrideFor(10, 4096, 10)).toBe(4);
  });
  it("sphereCase: кубічні комірки", () => {
    const s = sphereCase({ diameter: 0.1, velocity: 1 });
    const d = s.domain;
    expect(d.size_y / d.ny).toBeCloseTo(d.size_x / d.nx, 12);
    expect(d.size_z / d.nz).toBeCloseTo(d.size_x / d.nx, 12);
  });
});
