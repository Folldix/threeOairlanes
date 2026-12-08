import { expect, test, type Page } from "@playwright/test";

/** Числовий вміст `data-testid` (формат `—` -> NaN). */
export async function num(page: Page, testId: string): Promise<number> {
  const t = (await page.getByTestId(testId).first().innerText()).replace(/\s/g, "");
  return Number(t.replace(",", "."));
}

/** Відкриває приклад зі стартового екрана й повертає в редактор. */
export async function openExample(page: Page, id: "sphere" | "cylinder" | "naca0012" | "ahmed", path = "/"): Promise<void> {
  await page.goto(`${path}#/`);
  await expect(page.getByTestId("webgpu-status")).toHaveAttribute("data-available", "true");
  await page.getByTestId(`start-example-${id}`).click();
  await expect(page.getByTestId("wizard")).toBeVisible();
}

/** Обирає найрідшу сітку (швидкі e2e) і запускає розрахунок. */
export async function startLowRes(page: Page): Promise<void> {
  await page.getByTestId("step-4").click();
  await page.getByTestId("preset-low").click();
  await page.getByTestId("btn-start").click();
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "running", { timeout: 60_000 });
}

/** Крок ліворуч/праворуч на Radix-слайдері через клавіатуру. */
export async function nudgeSlider(page: Page, testId: string, key: "ArrowLeft" | "ArrowRight" | "Home" | "End", times = 1): Promise<void> {
  const thumb = page.getByTestId(testId).getByRole("slider");
  await thumb.focus();
  for (let i = 0; i < times; i++) await thumb.press(key);
}

/** Пропускає тест, якщо у браузері немає WebGPU-адаптера (типово для CI без GPU). */
export async function requireWebGpu(page: Page): Promise<void> {
  await page.goto("/");
  const ok = await page.evaluate(async () => {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    if (!gpu) return false;
    try { return (await gpu.requestAdapter()) !== null; } catch { return false; }
  });
  test.skip(!ok, "WebGPU-адаптер недоступний (CI без GPU)");
}
