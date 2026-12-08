import type { RunEvent } from "./types";

export function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v["type"] === "run_event" && typeof v["run_id"] === "string" && typeof v["status"] === "string";
}

export interface RunSocketHandlers {
  onEvent: (e: RunEvent) => void;
  onOpen?: () => void;
  onClose?: (ev: CloseEvent) => void;
  onError?: (ev: Event) => void;
}

/** Підписка на `/ws/runs/{id}`. Повертає функцію закриття. */
export function subscribeRun(baseWsUrl: string, runId: string, h: RunSocketHandlers): () => void {
  const ws = new WebSocket(`${baseWsUrl.replace(/\/$/, "")}/ws/runs/${encodeURIComponent(runId)}`);
  ws.onmessage = (m) => {
    try {
      const data: unknown = JSON.parse(String(m.data));
      if (isRunEvent(data)) h.onEvent(data);
    } catch {
      /* ігноруємо некоректні кадри */
    }
  };
  if (h.onOpen) ws.onopen = h.onOpen;
  if (h.onClose) ws.onclose = h.onClose;
  if (h.onError) ws.onerror = h.onError;
  return () => ws.close();
}

/** `http(s)://host` -> `ws(s)://host`. */
export const toWsUrl = (httpUrl: string): string => httpUrl.replace(/^http/, "ws");
