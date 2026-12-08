// Збирає crates/solver-wasm (wasm-pack) і копіює pkg у apps/web/src/wasm/pkg.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = spawnSync("wasm-pack build crates/solver-wasm --target web", {
  cwd: root,
  stdio: "inherit",
  shell: true,
});
if (run.status !== 0) process.exit(run.status ?? 1);

const src = resolve(root, "crates/solver-wasm/pkg");
const dst = resolve(root, "apps/web/src/wasm/pkg");
rmSync(dst, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });
cpSync(src, dst, { recursive: true });
console.log(`wasm pkg -> ${dst}`);
