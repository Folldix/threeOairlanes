#!/usr/bin/env node
// Локальний стенд AeroTunnel однією командою: `pnpm stack`.
//   1) server/.env з server/.env.example (якщо ще немає; лише для локальної розробки);
//   2) образ ParaView (profile images) і OpenFOAM (docker pull, якщо відсутній);
//   3) docker compose up -d --build (API, worker, maintenance, Postgres, Redis, MinIO, Caddy);
//   4) збірка WASM і Vite dev-сервер вебклієнта (на передньому плані).
// Прапорці: --server-only (без вебу), --down (зупинити стек; томи зберігаються).
import { spawnSync, spawn } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "server");
const compose = ["compose", "-f", join(server, "docker-compose.yml")];
const args = new Set(process.argv.slice(2));
const isWin = process.platform === "win32";

function run(cmd, cmdArgs, opts = {}) {
  console.log(`\n> ${cmd} ${cmdArgs.join(" ")}`);
  const r = spawnSync(cmd, cmdArgs, { stdio: "inherit", cwd: root, shell: isWin && cmd === "pnpm", ...opts });
  if (r.status !== 0) {
    console.error(`Команда завершилась з кодом ${r.status ?? r.error?.message}`);
    process.exit(r.status ?? 1);
  }
}

function quiet(cmd, cmdArgs) {
  return spawnSync(cmd, cmdArgs, { cwd: root, stdio: "ignore" }).status === 0;
}

if (!quiet("docker", ["info"])) {
  console.error("Docker недоступний: запустіть Docker Desktop (або демон Docker) і повторіть.");
  process.exit(1);
}

if (args.has("--down")) {
  run("docker", [...compose, "down"]);
  process.exit(0);
}

const envFile = join(server, ".env");
if (!existsSync(envFile)) {
  copyFileSync(join(server, ".env.example"), envFile);
  console.log("Створено server/.env з .env.example (тестові паролі — лише для локального стенду).");
}

const foamImage = process.env.FOAM_IMAGE ?? "opencfd/openfoam-default:2406";
if (!quiet("docker", ["image", "inspect", foamImage])) run("docker", ["pull", foamImage]);
run("docker", [...compose, "--profile", "images", "build", "paraview"]);
run("docker", [...compose, "up", "-d", "--build"]);

const port = process.env.PROXY_PORT ?? "8080";
let healthy = false;
for (let i = 0; i < 60 && !healthy; i++) {
  try {
    healthy = (await fetch(`http://localhost:${port}/api/health`)).ok;
  } catch {
    /* API ще стартує */
  }
  if (!healthy) await new Promise((r) => setTimeout(r, 2000));
}
console.log(healthy ? "\nAPI готовий (/api/health = ok)." : "\nAPI ще не відповідає — перевірте `docker compose -f server/docker-compose.yml logs api`.");
console.log(`Сервер: http://localhost:${port} (API /api, WebSocket /ws, presigned MinIO) — через Caddy.`);
if (args.has("--server-only")) {
  console.log("Зупинити: pnpm stack -- --down");
  process.exit(0);
}

if (!existsSync(join(root, "node_modules"))) run("pnpm", ["install"]);
run("pnpm", ["build:wasm"]);
console.log("\nВеб: http://localhost:5173 (браузер із WebGPU). Ctrl+C зупиняє лише веб; сервер: pnpm stack -- --down");
const web = spawn("pnpm", ["dev"], { stdio: "inherit", cwd: root, shell: isWin });
web.on("exit", (code) => process.exit(code ?? 0));
