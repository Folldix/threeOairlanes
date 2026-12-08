import type { BackendKind, SolverBackend } from "./types";
import { TauriBackend } from "./tauri/TauriBackend";
import { WasmBackend } from "./wasm/WasmBackend";

/**
 * Фабрика бекендів. UI не знає, який саме бекенд працює.
 * `createBackend` синхронна, тому сам клас TauriBackend (без залежностей) імпортується статично,
 * а `@tauri-apps/api` вантажиться динамічно всередині `TauriBackend.init()` (окремий lazy-чанк).
 */
export function createBackend(kind: BackendKind = "wasm"): SolverBackend {
  switch (kind) {
    case "wasm":
      return new WasmBackend();
    case "tauri":
      return new TauriBackend();
  }
}
