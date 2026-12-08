import type { RunStatus } from "./types";

// TODO(server): тип WS-події `run_event` відсутній в OpenAPI — описаний вручну.
// Винести в схему сервера (Pydantic-модель + components.schemas) і прибрати цей файл.
export interface RunEvent {
  type: "run_event";
  run_id: string;
  status: RunStatus;
  progress: number;
  step: number;
  cd: number | null;
  cl: number | null;
}

export function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v["type"] === "run_event" && typeof v["run_id"] === "string" && typeof v["status"] === "string";
}
