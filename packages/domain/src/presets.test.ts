import { describe, expect, it } from "vitest";
import { GRID_PRESETS, defaultModelCenter, evaluatePresets, maxCellsForLimits, planGrid } from "./index";

describe("планувач сітки", () => {
  it("кубічні комірки, кількість комірок на L", () => {
    const p = planGrid({ x: 0.05, y: 0.05, z: 0.05 }, 24);
    const d = p.domain;
    expect(d.size_x / d.nx).toBeCloseTo(0.05 / 24, 12);
    expect(d.size_y / d.ny).toBeCloseTo(0.05 / 24, 12);
    expect(d.nx).toBe(288);
    expect(d.ny).toBe(96);
    expect(d.nz).toBe(96);
  });
  it("fullSpan: nz = розмах моделі", () => {
    const p = planGrid({ x: 0.05, y: 0.05, z: 0.05, fullSpan: true }, 24);
    expect(p.domain.nz).toBe(24);
  });
  it("центр моделі між входом і виходом", () => {
    const c = defaultModelCenter({ size_x: 12, size_y: 4, size_z: 4 });
    expect(c[0]).toBeCloseTo((3.5 / 12) * 12, 12);
    expect(c[1]).toBe(2);
  });
  it("пресети монотонні; великі блокуються за ліміт", () => {
    const m = { x: 1, y: 1, z: 1 };
    const limit = maxCellsForLimits(128 * 1024 ** 2, 256 * 1024 ** 2);
    const ev = evaluatePresets(m, limit);
    expect(ev.map((e) => e.preset.id)).toEqual(GRID_PRESETS.map((p) => p.id));
    for (let i = 1; i < ev.length; i++) expect(ev[i]!.plan.cells).toBeGreaterThan(ev[i - 1]!.plan.cells);
    expect(ev[0]!.blocked).toBe(false);
    expect(ev[3]!.blocked).toBe(true);
    expect(ev[3]!.reason).toContain("ліміт");
    expect(evaluatePresets(m, null).every((e) => !e.blocked)).toBe(true);
  });
});
