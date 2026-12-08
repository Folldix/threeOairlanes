import type { BackendKind, SolverBackend } from "./types";
import { TauriBackend } from "./tauri/TauriBackend";
import { WasmBackend } from "./wasm/WasmBackend";

/** Вибір бекенда за середовищем: усередині Tauri-вікна — нативний, інакше WASM у Web Worker. */
export function detectBackendKind(): BackendKind {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? "tauri" : "wasm";
}

/**
 * Фабрика бекендів. UI не знає, який саме бекенд працює.
 * `createBackend` синхронна, тому сам клас TauriBackend (без залежностей) імпортується статично,
 * а `@tauri-apps/api` вантажиться динамічно всередині `TauriBackend.init()` (окремий lazy-чанк).
 */
export function createBackend(kind: BackendKind = detectBackendKind()): SolverBackend {
  switch (kind) {
    case "wasm":
      return new WasmBackend();
    case "tauri":
      return new TauriBackend();
  }
}
