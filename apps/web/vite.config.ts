import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

// WASM-pkg кладе `pnpm build:wasm` у src/wasm/pkg (gitignored).
const wasmPkg = fileURLToPath(new URL("./src/wasm/pkg/aerotunnel_solver_wasm.js", import.meta.url));

// COOP/COEP — для майбутнього SharedArrayBuffer (cross-origin isolation).
const isolation: Plugin = {
  name: "cross-origin-isolation",
  configureServer: (s) => void s.middlewares.use((_, res, next) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    next();
  }),
  configurePreviewServer: (s) => void s.middlewares.use((_, res, next) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    next();
  }),
};

export default defineConfig({
  plugins: [react(), tailwindcss(), isolation],
  resolve: { alias: { "@aero-tunnel/wasm-pkg": wasmPkg } },
  worker: { format: "es" },
  build: { target: "es2022" },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});
