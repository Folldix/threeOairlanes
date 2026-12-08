import { expect, test } from "@playwright/test";
import { nudgeSlider, num, openExample, requireWebGpu, startLowRes } from "./helpers";

const EXAMPLES = "apps/web/public/examples";

test.describe("Основний потік: Модель -> Труба -> Потік -> Запуск -> Результати", () => {
  test.beforeEach(async ({ page }) => {
    await requireWebGpu(page);
    page.on("pageerror", (e) => console.error("pageerror:", e.message));
  });

  test("(а) завантаження STL: замкнена сітка, кількість трикутників > 0", async ({ page }) => {
    await page.goto("/#/editor");
    await expect(page.getByTestId("wizard")).toBeVisible();
    await page.getByTestId("model-file-input").setInputFiles(`${EXAMPLES}/naca0012.stl`);
    await expect(page.getByTestId("model-closed")).toHaveText("так", { timeout: 60_000 });
    await expect.poll(() => num(page, "model-triangles")).toBeGreaterThan(0);
    // «Модель -> Труба -> Потік»: кроки візарда доступні, панелі перемикаються.
    for (const n of [2, 3, 4, 5]) {
      await page.getByTestId(`step-${n}`).click();
      await expect(page.getByTestId(`step-panel-${n}`)).toBeVisible();
    }
  });

  test("(б) запуск: step росте, Cd скінченне, статус running", async ({ page }) => {
    await openExample(page, "sphere");
    await startLowRes(page);
    await expect.poll(() => num(page, "stat-step"), { timeout: 60_000 }).toBeGreaterThan(0);
    const s1 = await num(page, "stat-step");
    await expect.poll(() => num(page, "stat-step"), { timeout: 60_000 }).toBeGreaterThan(s1);
    await expect.poll(async () => Number.isFinite(await num(page, "stat-cd"))).toBe(true);
    expect(await num(page, "stat-cd")).toBeGreaterThan(0);
    expect(await num(page, "stat-mlups")).toBeGreaterThan(0);
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "running");
    await page.getByTestId("btn-pause").click();
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "paused");
  });

  test("(в) зміна швидкості на льоту: Re змінюється, step не скидається, Cd оновлюється", async ({ page }) => {
    await openExample(page, "sphere");
    await startLowRes(page);
    await page.getByTestId("step-3").click();
    await expect.poll(() => num(page, "stat-step"), { timeout: 60_000 }).toBeGreaterThan(200);
    const re0 = await num(page, "stat-re");
    const cd0 = await num(page, "stat-cd");
    const stepBefore = await num(page, "stat-step");
    await nudgeSlider(page, "velocity-slider", "ArrowLeft", 12);
    await expect.poll(() => num(page, "stat-re")).toBeLessThan(re0);
    // Розрахунок продовжується без перезапуску: step не менший, ніж до зміни, і далі росте.
    await expect.poll(() => num(page, "stat-step"), { timeout: 60_000 }).toBeGreaterThan(stepBefore);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "running");
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    // Нижчий Re -> інший Cd (сфера: Cd росте при зменшенні Re).
    await expect.poll(() => num(page, "stat-cd"), { timeout: 60_000 }).not.toBe(cd0);
    const steps: number[] = [];
    for (let i = 0; i < 3; i++) {
      steps.push(await num(page, "stat-step"));
      await page.waitForTimeout(500);
    }
    expect(steps).toEqual([...steps].sort((a, b) => a - b)); // монотонно, без скидання
  });

  test("(г) графіки: force-chart має точки, індикатор збіжності присутній", async ({ page }) => {
    await openExample(page, "sphere");
    await startLowRes(page);
    await expect(page.getByTestId("convergence-indicator")).toBeVisible();
    const poly = page.getByTestId("force-chart").locator("polyline");
    await expect(poly.first()).toBeAttached({ timeout: 60_000 });
    await expect
      .poll(async () => ((await poly.first().getAttribute("points")) ?? "").trim().split(/\s+/).filter(Boolean).length, { timeout: 90_000 })
      .toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId("convergence-indicator")).toHaveAttribute("data-converged", /true|false/);
  });

  test("(ґ) потік до «Результатів»: прогін зберігається й з'являється у таблиці", async ({ page }) => {
    await openExample(page, "sphere");
    await startLowRes(page);
    await expect.poll(() => num(page, "stat-step"), { timeout: 60_000 }).toBeGreaterThan(0);
    await page.getByTestId("btn-pause").click();
    await page.getByTestId("step-5").click();
    await page.getByTestId("save-run").click();
    await page.getByTestId("nav-results").click();
    await expect(page.getByTestId("results-screen")).toBeVisible();
    await expect(page.getByTestId("runs-table")).toBeVisible();
  });
});
