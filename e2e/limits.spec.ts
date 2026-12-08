import { expect, test } from "@playwright/test";
import { openExample, requireWebGpu } from "./helpers";

test("(д) перевищення ліміту пам'яті браузера -> підказка переходу в десктоп (dev-хук ?maxCells=)", async ({ page }) => {
  await requireWebGpu(page);
  // `?maxCells=` (лише dev) примусово занижує ліміт комірок: «низька» (≈0.8 млн) влазить, решта — ні.
  await openExample(page, "sphere", "/?maxCells=1500000");
  await page.getByTestId("step-4").click();
  await expect(page.getByTestId("preset-low")).toHaveAttribute("data-blocked", "false");
  await expect(page.getByTestId("preset-ultra")).toHaveAttribute("data-blocked", "true");
  await expect(page.getByTestId("preset-ultra")).toBeDisabled();
  // Підказка є і в панелі кроку «Сітка», і в сайдбарі (блокуюча помилка для обраного пресету «Середня»).
  const hint = page.getByTestId("step-panel-4").getByTestId("desktop-hint");
  await expect(hint).toBeVisible();
  const href = await hint.getByTestId("desktop-deeplink").getAttribute("href");
  expect(href).toMatch(/^aerotunnel:\/\/open\?case=./);
});

test("(д') без ліміту всі доступні пресети не блокуються підказкою для малої сітки", async ({ page }) => {
  await requireWebGpu(page);
  await openExample(page, "sphere");
  await page.getByTestId("step-4").click();
  await expect(page.getByTestId("preset-low")).toHaveAttribute("data-blocked", "false");
});

test("(е) без WebGPU -> повідомлення webgpu-missing", async ({ page }) => {
  await page.addInitScript(() => {
    // `gpu` визначений на Navigator.prototype — видаляємо звідти (і з екземпляра на випадок власної властивості).
    try { delete (Navigator.prototype as unknown as Record<string, unknown>).gpu; } catch { /* ignore */ }
    try { delete (navigator as unknown as Record<string, unknown>).gpu; } catch { /* ignore */ }
  });
  await page.goto("/#/");
  expect(await page.evaluate(() => "gpu" in navigator)).toBe(false);
  await expect(page.getByTestId("webgpu-missing")).toBeVisible();
  await expect(page.getByTestId("webgpu-status")).toHaveAttribute("data-available", "false");
});
