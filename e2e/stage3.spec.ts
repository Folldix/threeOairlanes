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
    page.on("pageerror", (e) => console.error("pageerror:", e.message));
  });

  test("знакова завихреність: синє й червоне по обидва боки сліду", async ({ page }) => {
    await requireWebGpu(page);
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
    await requireWebGpu(page);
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

  test("режим презентації: перемикач, клавіша P, світла тема (без GPU)", async ({ page }) => {
    await page.goto("/#/");
    await page.getByTestId("start-example-sphere").click();
    await expect(page.getByTestId("wizard")).toBeVisible();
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

/** Проба головного потоку: інтервали rAF, long tasks (>50 мс, фільтруємо >200 мс) і зміни лічильника кроків. */
async function installProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __probe: { maxGap: number; frames: number; long: number[]; steps: number[]; stop: boolean } };
    const probe = { maxGap: 0, frames: 0, long: [] as number[], steps: [] as number[], stop: false };
    w.__probe = probe;
    let last = performance.now();
    const tick = (t: number) => {
      probe.maxGap = Math.max(probe.maxGap, t - last);
      last = t;
      probe.frames++;
      if (!probe.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) probe.long.push(e.duration);
    }).observe({ type: "longtask", buffered: false });
    const el = document.querySelector('[data-testid="stat-step"]')!;
    const record = () => probe.steps.push(Number(el.textContent!.replace(/\s/g, "")));
    new MutationObserver(record).observe(el, { childList: true, characterData: true, subtree: true });
  });
}

test.describe("Етап 3, крок 5: попередження Re_cell і зміна швидкості на льоту", () => {
  test.beforeEach(async ({ page }) => {
    await requireWebGpu(page);
    page.on("pageerror", (e) => console.error("pageerror:", e.message));
  });

  test("Re_cell росте з U і спадає з подрібненням сітки (попередження до запуску)", async ({ page }) => {
    await openExample(page, "naca0012");
    await expect(page.getByTestId("trt-warning")).toHaveCount(0);
    await page.getByTestId("step-3").click();
    await nudgeSlider(page, "velocity-slider", "End");
    const warn = page.getByTestId("trt-warning");
    await expect(warn).toBeVisible();
    await expect(warn).toHaveAttribute("data-risk", "true");
    const coarse = Number(await warn.getAttribute("data-re-cell"));
    expect(coarse).toBeGreaterThan(7);
    // подрібнення сітки зменшує Re_cell = Re / (комірок на L) за незмінного U
    await page.getByTestId("step-4").click();
    await page.getByTestId("preset-low").click();
    await expect.poll(async () => Number(await warn.getAttribute("data-re-cell"))).toBeGreaterThan(coarse - 1e-9);
    const low = Number(await warn.getAttribute("data-re-cell"));
    await page.getByTestId("preset-high").click();
    await expect.poll(async () => Number(await warn.getAttribute("data-re-cell"))).toBeLessThan(low);
    // повернення U до малого значення знімає попередження
    await page.getByTestId("step-3").click();
    await nudgeSlider(page, "velocity-slider", "Home");
    await expect(page.getByTestId("trt-warning")).toHaveCount(0);
  });

  test("зміна швидкості під час розрахунку: крок не скидається, кадри йдуть, головний потік не фризить", async ({ page }) => {
    await openExample(page, "cylinder");
    await startLowRes(page);
    await expect.poll(() => num(page, "stat-step"), { timeout: 90_000 }).toBeGreaterThan(300);
    await installProbe(page);
    const stepBefore = await num(page, "stat-step");
    const shotA = await page.getByTestId("viewport").screenshot();
    // рух повзунка швидкості: серія кроків з паузами, як у живій взаємодії
    await page.getByTestId("step-3").click();
    const thumb = page.getByTestId("velocity-slider").getByRole("slider");
    await thumb.focus();
    for (let i = 0; i < 12; i++) {
      await thumb.press(i < 8 ? "ArrowRight" : "ArrowLeft");
      await page.waitForTimeout(80);
    }
    await page.waitForTimeout(1500);
    const probe = await page.evaluate(() => {
      const p = (window as unknown as { __probe: { maxGap: number; frames: number; long: number[]; steps: number[]; stop: boolean } }).__probe;
      p.stop = true;
      return { maxGap: p.maxGap, frames: p.frames, long: p.long, steps: p.steps };
    });
    const stepAfter = await num(page, "stat-step");
    console.log("probe", JSON.stringify({ stepBefore, stepAfter, ...probe, steps: probe.steps.length }));
    // крок не скинувся і лише зростає; лічильник оновлювався протягом руху (кадри/скаляри надходять)
    expect(stepAfter).toBeGreaterThan(stepBefore);
    expect(probe.steps.length).toBeGreaterThan(5);
    for (let i = 1; i < probe.steps.length; i++) expect(probe.steps[i]!).toBeGreaterThanOrEqual(probe.steps[i - 1]!);
    expect(Math.min(...probe.steps)).toBeGreaterThanOrEqual(stepBefore);
    // немає зависань: інтервал між rAF-кадрами і long tasks < 200 мс
    expect(probe.frames).toBeGreaterThan(30);
    expect(probe.maxGap).toBeLessThan(200);
    expect(probe.long.filter((d) => d > 200)).toEqual([]);
    // зображення в'юпорта змінюється (потік еволюціонує, зріз оновлюється)
    const shotB = await page.getByTestId("viewport").screenshot();
    expect(Buffer.compare(shotA, shotB)).not.toBe(0);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "running");
    await expect(page.getByTestId("run-error")).toHaveCount(0);
    // максимальне U на грубій сітці (Re_cell >> 7): живе попередження TRT; ядро або тримається, або
    // повідомляє про типізовану помилку (NaN/Diverged) — тихого зависання бути не може.
    await nudgeSlider(page, "velocity-slider", "End");
    const w = page.getByTestId("trt-warning");
    await expect(w).toBeVisible();
    expect(Number(await w.getAttribute("data-re-cell"))).toBeGreaterThan(7);
    await expect.poll(async () => (await page.getByTestId("run-status").getAttribute("data-status")) ?? "", { timeout: 60_000 }).toMatch(/running|error/);
    if ((await page.getByTestId("run-status").getAttribute("data-status")) === "error") {
      await expect(page.getByTestId("run-error")).toBeVisible();
      console.log("високе Re_cell -> помилка ядра:", await page.getByTestId("run-error").innerText());
    }
  });
});
