import type { BackendKind, SolverBackend } from "./types";
import { WasmBackend } from "./wasm/WasmBackend";

/**
 * Фабрика бекендів. UI не знає, який саме бекенд працює.
 * TODO: TauriBackend (src/tauri/TauriBackend.ts) додає інший агент — підключити тут
 * через динамічний імпорт, щоб вебова збірка не тягнула `@tauri-apps/*`:
 *   case "tauri": return new (await import("./tauri/TauriBackend")).TauriBackend();
 */
export function createBackend(kind: BackendKind = "wasm"): SolverBackend {
  switch (kind) {
    case "wasm":
      return new WasmBackend();
    case "tauri":
      throw new Error("TauriBackend ще не реалізовано (src/tauri/TauriBackend.ts).");
  }
}
