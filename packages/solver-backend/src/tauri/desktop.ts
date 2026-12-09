import type { Unsubscribe } from "../types";

/**
 * Нативні можливості десктопа (діалоги, `.aero`, deep links). Усі виклики лише через динамічний імпорт
 * `@tauri-apps/api` — у вебовий бандл не потрапляє. Поза Tauri-вікном функції відхиляються/повертають null.
 */

export interface DeepLinkInline { kind: "inline"; url: string; case: unknown }
export interface DeepLinkRemote { kind: "remote"; url: string; id: string }
export type DeepLinkPayload = DeepLinkInline | DeepLinkRemote;

export interface OpenedProject {
  version: number;
  case: unknown;
  geometry?: { name: string; format: string; zUp: boolean; embedded: boolean; path: string | null } | null;
  geometryInfo?: unknown;
  geometryWarning?: string | null;
}

export const isTauri = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: inv } = await import("@tauri-apps/api/core");
  return inv<T>(cmd, args);
}

export interface AvailableUpdate {
  version: string;
  notes?: string;
  /** Завантажити, встановити та перезапустити застосунок. */
  install(): Promise<void>;
}

/**
 * Тихий чек оновлень (лише Tauri, лише release, де зареєстровано плагін). Будь-яка помилка
 * (dev без плагіна, плейсхолдер pubkey, офлайн, немає релізу) -> `null` + `console.debug`.
 */
export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  if (!isTauri()) return null;
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (!update) return null;
    return {
      version: update.version,
      ...(update.body ? { notes: update.body } : {}),
      async install() {
        await update.downloadAndInstall();
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      },
    };
  } catch (e) {
    console.debug("updater: пропущено", e);
    return null;
  }
}

/** Діалог «Зберегти як…» + запис `.aero` (з вбудованою моделлю, якщо вона завантажена). Повертає шлях або `null`. */
export async function saveProjectWithDialog(caseDef: unknown, defaultName = "project.aero"): Promise<string | null> {
  const path = await invoke<string | null>("pick_project_save", { defaultName });
  if (!path) return null;
  return invoke<string>("save_project", { path, case: caseDef, embedGeometry: true });
}

/** Діалог відкриття + читання `.aero`. `null`, якщо скасовано. */
export async function openProjectWithDialog(): Promise<OpenedProject | null> {
  const path = await invoke<string | null>("pick_project_open");
  if (!path) return null;
  return invoke<OpenedProject>("open_project", { path });
}

/**
 * Підписка на `deeplink://open` + забирає deep link, що запустив застосунок (холодний старт).
 * Повертає функцію відписки.
 */
export async function onDeepLink(cb: (p: DeepLinkPayload) => void): Promise<Unsubscribe> {
  const { listen } = await import("@tauri-apps/api/event");
  const un = await listen<DeepLinkPayload>("deeplink://open", (e) => cb(e.payload));
  const pending = await invoke<DeepLinkPayload | null>("take_pending_deeplink");
  if (pending) cb(pending);
  return un;
}
