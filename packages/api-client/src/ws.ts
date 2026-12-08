import { isRunEvent, type RunEvent } from "./runEvents";

export interface RunSocketHandlers {
  onEvent: (e: RunEvent) => void;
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
  if (h.onClose) ws.onclose = h.onClose;
  if (h.onError) ws.onerror = h.onError;
  return () => ws.close();
}
