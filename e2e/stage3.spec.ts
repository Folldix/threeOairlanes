import { expect, test, type Page } from "@playwright/test";
import { nudgeSlider, num, openExample, requireWebGpu, startLowRes } from "./helpers";

/** Каталог для знімків (scratchpad сесії; `E2E_SHOTS`), за замовчуванням — test-results. */
const SHOTS = process.env["E2E_SHOTS"] ?? "test-results/stage3";

/** Кількість «синіх» і «червоних» пікселів у знімку в'юпорта (дивергентна шкала: синій < 0 < червоний). */
async function countBlueRed(page: Page): Promise<{ blue: number; red: number }> {
  const png = await page.getByTestId("viewport").screenshot();
  const b64 = png.toString("base64");
  return page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext("2d")!;
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let blue = 0;
    let red = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i]!, gg = d[i + 1]!, b = d[i + 2]!;
      if (b > r + 60 && b > gg + 20) blue++;
      else if (r > b + 60 && r > gg + 20) red++;
    }
    return { blue, red };
  }, b64);
}

test.describe("Етап 3, крок 3", () => {
  test.beforeEach(async ({ page }) => {
    await requireWebGpu(page);
    page.on("pageerror", (e) => console.error("pageerror:", e.message));
  });

  test("знакова завихреність: синє й червоне по обидва боки сліду", async ({ page }) => {
    await openExample(page, "cylinder");
    await startLowRes(page);
    await page.getByTestId("particles-toggle").uncheck();
    await expect.poll(() => num(page, "stat-step"), { timeout: 90_000 }).toBeGreaterThan(1500);
    await page.getByTestId("slice-field").selectOption("vorticityN");
    await expect(page.getByTestId("colorbar")).toHaveAttribute("data-colormap", "diverging");
    await page.waitForTimeout(1500);
    await page.getByTestId("viewport").screenshot({ path: `${SHOTS}/vorticity-signed.png` });
    const sig = await countBlueRed(page);
    await page.getByTestId("slice-field").selectOption("speed");
    await page.waitForTimeout(1000);
    const base = await countBlueRed(page);
    console.log("vorticityN", sig, "speed", base);
    expect(sig.red).toBeGreaterThan(base.red + 300);
    expect(sig.blue).toBeGreaterThan(300);
    await expect(page.getByTestId("run-error")).toHaveCount(0);
  });

  test("попередження TRT при великому U і ре-рендер без перезавантаження меша", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __bufData: number };
      w.__bufData = 0;
      const wrap = (proto: { bufferData: (...a: unknown[]) => void }) => {
        const orig = proto.bufferData;
        proto.bufferData = function (this: unknown, ...a: unknown[]) {
          w.__bufData++;
          return orig.apply(this, a);
        };
      };
      wrap(WebGL2RenderingContext.prototype as never);
    });
    await page.reload(); // init-скрипт діє лише на нові навігації
    await openExample(page, "naca0012");
    await expect(page.getByTestId("trt-warning")).toHaveCount(0);
    await page.getByTestId("step-3").click();
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => (window as unknown as { __bufData: number }).__bufData);
    await nudgeSlider(page, "velocity-slider", "ArrowRight", 8);
    await nudgeSlider(page, "velocity-slider", "ArrowLeft", 3);
    await nudgeSlider(page, "velocity-slider", "End");
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => (window as unknown as { __bufData: number }).__bufData);
    expect(after - before).toBe(0); // зміна U не перевантажує меш
    const w = page.getByTestId("trt-warning");
    await expect(w).toBeVisible();
    expect(Number(await w.getAttribute("data-re-cell"))).toBeGreaterThan(7);
    await expect(w.getByTestId("trt-desktop-link")).toHaveAttribute("href", /^aerotunnel:\/\/open\?case=/);
    await page.getByTestId("viewport").screenshot({ path: `${SHOTS}/trt-warning.png` });
  });

  test("режим презентації: перемикач, клавіша P, світла тема", async ({ page }) => {
    await openExample(page, "sphere");
    const root = page.locator("[data-presentation]").first();
    await expect(root).toHaveAttribute("data-presentation", "false");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await page.getByTestId("presentation-toggle").click();
    await expect(root).toHaveAttribute("data-presentation", "true");
    await expect(page.getByTestId("sidebar")).toBeHidden();
    await expect(page.locator("html")).toHaveClass(/light/);
    await page.getByTestId("viewport").screenshot({ path: `${SHOTS}/presentation.png` });
    await page.keyboard.press("p");
    await expect(root).toHaveAttribute("data-presentation", "false");
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.keyboard.press("P");
    await expect(root).toHaveAttribute("data-presentation", "true");
    await page.getByTestId("presentation-toggle").click();
    await expect(root).toHaveAttribute("data-presentation", "false");
  });

  test("сторінка завантаження: рекомендований інсталятор за ОС", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", { value: { platform: "macOS" }, configurable: true });
    });
    await page.goto("/#/desktop");
    await page.reload(); // goto з hash у межах того ж документа не перезапускає init-скрипт
    const rec = page.getByTestId("download-recommended");
    await expect(rec).toHaveAttribute("data-os", "macos");
    await expect(page.getByTestId("download-macos-universal")).toHaveAttribute("data-recommended", "true");
    await expect(page.getByTestId("help-windows")).toContainText("Все одно запустити");
    await expect(page.getByTestId("help-macos")).toContainText("xattr -dr com.apple.quarantine");
    await expect(page.getByTestId("unsigned-note")).toBeVisible();
    await expect(page.getByTestId("download-recommended-link")).toHaveAttribute("href", /github\.com\/.*\/releases\/latest/);
    await page.screenshot({ path: `${SHOTS}/download.png`, fullPage: true });
  });
});
