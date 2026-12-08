import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// Dev/E2E-хук: `?maxCells=N` занижує ліміт сітки браузера (див. `withDevMaxCells` у @aero-tunnel/ui). Лише у dev.
if (import.meta.env.DEV) {
  const v = Number(new URLSearchParams(location.search).get("maxCells"));
  if (Number.isFinite(v) && v > 0) (globalThis as { __AERO_MAX_CELLS__?: number }).__AERO_MAX_CELLS__ = v;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
