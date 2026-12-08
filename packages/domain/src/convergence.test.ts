import { describe, expect, it } from "vitest";
import { buildDesktopDeepLink, convergenceStatus, defaultCase, parseDesktopDeepLink } from "./index";

const series = (n: number, f: (i: number) => [number, number]) =>
  Array.from({ length: n }, (_, i) => {
    const [cd, cl] = f(i);
    return { step: i * 100, cd, cl };
  });

describe("convergenceStatus", () => {
  it("мало відліків -> не збіглось", () => {
    const r = convergenceStatus(series(5, () => [1, 0]));
    expect(r.converged).toBe(false);
    expect(r.cdVariation).toBeNull();
  });
  it("коливання < 1 % -> збіглось", () => {
    const r = convergenceStatus(series(30, (i) => [1 + 0.002 * Math.sin(i), 0.001 * Math.cos(i)]));
    expect(r.converged).toBe(true);
    expect(r.cdVariation!).toBeLessThan(0.01);
  });
  it("коливання > 1 % -> ні", () => {
    expect(convergenceStatus(series(30, (i) => [1 + 0.05 * Math.sin(i), 0])).converged).toBe(false);
    expect(convergenceStatus(series(30, (i) => [1, 0.05 * Math.sin(i)])).converged).toBe(false);
  });
  it("дрейф у вікні враховується, старі відліки — ні", () => {
    const h = [...series(30, (i) => [2 - i * 0.05, 0]), ...series(20, () => [0.5, 0])];
    expect(convergenceStatus(h).converged).toBe(true);
    expect(convergenceStatus(h, { window: 40 }).converged).toBe(false);
  });
  it("NaN відфільтровуються", () => {
    expect(convergenceStatus(series(25, (i) => [i === 3 ? NaN : 1, 0])).converged).toBe(true);
  });
});

describe("deep link", () => {
  it("round-trip кейсу (включно з кирилицею)", () => {
    const c = defaultCase();
    c.name = "Сфера — тест ✓";
    const url = buildDesktopDeepLink(c);
    expect(url.startsWith("aerotunnel://open?case=")).toBe(true);
    expect(parseDesktopDeepLink(url)).toEqual(c);
  });
  it("некоректні посилання -> null", () => {
    expect(parseDesktopDeepLink("https://x")).toBeNull();
    expect(parseDesktopDeepLink("aerotunnel://open?case=!!!")).toBeNull();
  });
});
