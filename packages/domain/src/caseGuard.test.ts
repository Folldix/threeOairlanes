import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TUNNEL,
  LBM_MAX_ANGLE_DEG,
  buildDesktopDeepLink,
  caseExtents,
  caseToSolverPlan,
  defaultCase,
  defaultModelCenter,
  lbmAnglesSupported,
  parseCaseCreate,
  parseDesktopDeepLink,
  regrid,
  sphereCase,
  utf8Encode,
  base64UrlEncode,
} from "./index";

const clone = (c: CaseCreate): Record<string, unknown> => JSON.parse(JSON.stringify(c)) as Record<string, unknown>;

describe("parseCaseCreate (зовнішні кейси: deep link, .aero)", () => {
  it("коректний кейс проходить без змін", () => {
    const c = defaultCase();
    expect(parseCaseCreate(clone(c))).toEqual(c);
  });

  it("відкидає об'єкти без обов'язкових полів або з полями не того типу", () => {
    expect(parseCaseCreate(null)).toBeNull();
    expect(parseCaseCreate({})).toBeNull();
    expect(parseCaseCreate([])).toBeNull();
    const noDomain = clone(defaultCase());
    delete noDomain["domain"];
    expect(parseCaseCreate(noDomain)).toBeNull();
    const badNx = clone(defaultCase());
    (badNx["domain"] as Record<string, unknown>)["nx"] = "96";
    expect(parseCaseCreate(badNx)).toBeNull();
    const badKind = clone(defaultCase());
    (badKind["geometry"] as Record<string, unknown>)["kind"] = "cube";
    expect(parseCaseCreate(badKind)).toBeNull();
    const nanU = clone(defaultCase());
    (nanU["flow"] as Record<string, unknown>)["inlet_velocity"] = Number.NaN;
    expect(parseCaseCreate(nanU)).toBeNull();
  });

  it("відкидає зайві ключі та підставляє типові значення необов'язкових полів потоку", () => {
    const raw = clone(defaultCase());
    raw["evil"] = "<script>";
    const flow = raw["flow"] as Record<string, unknown>;
    delete flow["density"];
    delete flow["sideslip_deg"];
    const c = parseCaseCreate(raw);
    expect(c).not.toBeNull();
    expect(c && "evil" in c).toBe(false);
    expect(c?.flow.density).toBeCloseTo(1.204, 6);
    expect(c?.flow.sideslip_deg).toBe(0);
  });

  it("deep link із некоректним JSON-кейсом -> null", () => {
    const url = `aerotunnel://open?case=${base64UrlEncode(utf8Encode(JSON.stringify({ name: "x" })))}`;
    expect(parseDesktopDeepLink(url)).toBeNull();
    expect(parseDesktopDeepLink(buildDesktopDeepLink(defaultCase()))).toEqual(defaultCase());
  });
});

describe("положення моделі відповідає налаштуванням труби", () => {
  it("відстань від входу до моделі = upstream · L", () => {
    const base = sphereCase({ diameter: 0.05, velocity: 0.03 });
    for (const tunnel of [DEFAULT_TUNNEL, { upstream: 1, downstream: 12, lateral: 4 }, { upstream: 8, downstream: 2, lateral: 4 }]) {
      const c = regrid(base, caseExtents(base, null)!, 24, tunnel);
      const plan = caseToSolverPlan(c, { tunnel });
      const L = c.reference.length;
      const dx = plan.dx;
      const frontCells = plan.obstacle.kind === "sphere" ? plan.obstacle.cx - plan.obstacle.r : NaN;
      expect(frontCells * dx).toBeCloseTo(tunnel.upstream * L, 3);
      expect(plan.issues.filter((i) => i.severity === "error")).toEqual([]);
    }
  });

  it("без налаштувань — типова пропорція 3 : 1 : 8", () => {
    const c = defaultModelCenter({ size_x: 12, size_y: 4, size_z: 4 });
    expect(c[0]).toBeCloseTo(3.5, 12);
    expect(defaultModelCenter({ size_x: 12, size_y: 4, size_z: 4 }, { upstream: 1, downstream: 10 })[0]).toBeCloseTo(1.5, 12);
  });
});

describe("кути для локального LBM", () => {
  it(`|α|, |β| > ${LBM_MAX_ANGLE_DEG}° — помилка плану (ядро їх відхиляє), сервер приймає до 90°`, () => {
    const c = defaultCase();
    const ok = caseToSolverPlan({ ...c, flow: { ...c.flow, angle_of_attack_deg: LBM_MAX_ANGLE_DEG } });
    expect(ok.issues.some((i) => i.path === "flow.angle_of_attack_deg" && i.severity === "error")).toBe(false);
    const bad = caseToSolverPlan({ ...c, flow: { ...c.flow, sideslip_deg: 75 } });
    expect(bad.issues.some((i) => i.path === "flow.sideslip_deg" && i.severity === "error")).toBe(true);
    expect(lbmAnglesSupported(60, -60)).toBe(true);
    expect(lbmAnglesSupported(61, 0)).toBe(false);
  });
});
