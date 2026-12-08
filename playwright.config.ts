import { defineConfig } from "@playwright/test";

// Окремий порт (5173 зазвичай зайнятий `pnpm dev`/Tauri dev); `--bypass-lock` — щоб Vite не відмовлявся при вже запущеному dev-сервері проєкту.
const PORT = Number(process.env.E2E_PORT ?? 5199);
const ORIGIN = `http://127.0.0.1:${PORT}`;

/**
 * E2E веб-клієнта. Використовує системний Edge (WebGPU є у штатній збірці),
 * Vite dev-сервер піднімається автоматично. Розрахунок іде на реальному GPU.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: ORIGIN,
    channel: "msedge",
    headless: true,
    launchOptions: {
      args: ["--enable-unsafe-webgpu", "--enable-features=WebGPU,Vulkan", "--ignore-gpu-blocklist"],
    },
    trace: "retain-on-failure",
  },
  webServer: {
    command: `pnpm --filter @aero-tunnel/web exec vite --host 127.0.0.1 --port ${PORT} --strictPort --bypass-lock`,
    url: ORIGIN,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
