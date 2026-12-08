import { create } from "zustand";
import {
  ApiError, createApiClient, subscribeRun, toWsUrl, uploadToPresignedUrl,
  type ApiClient, type Result, type RunEvent, type RunStatus, type StlValidation,
} from "@aero-tunnel/api-client";
import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { DEFAULT_SOLVER } from "@aero-tunnel/domain";
import { useSimStore } from "./store";

export interface ServerRun {
  id: string;
  caseId: string;
  name: string;
  status: RunStatus;
  stage: string | null;
  progress: number;
  step: number;
  /** Залишки: ім'я -> [step, value][] */
  residuals: Record<string, [number, number][]>;
  forces: { step: number; cd: number; cl: number }[];
  logTail: string[];
  error: string | null;
  result: Result | null;
  /** Копія кейсу на момент відправки (для відображення результатів). */
  caseDef: CaseCreate;
  createdAt: number;
}

export const TERMINAL: readonly RunStatus[] = ["done", "failed", "cancelled"];
export const isTerminal = (s: RunStatus): boolean => TERMINAL.includes(s);

interface Persisted {
  baseUrl: string;
  userId: string;
  projectId: string | null;
}
const KEY = "aerotunnel.server";

function load(): Persisted {
  const fallback: Persisted = { baseUrl: "http://localhost:8000", userId: `web-${Math.random().toString(36).slice(2, 10)}`, projectId: null };
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    if (raw) return { ...fallback, ...(JSON.parse(raw) as Partial<Persisted>) };
  } catch {
    /* ignore */
  }
  return fallback;
}
const save = (p: Persisted): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
};

export interface ServerState extends Persisted {
  runs: ServerRun[];
  selectedId: string | null;
  busy: boolean;
  message: { kind: "error" | "info"; text: string } | null;
  setBaseUrl(url: string): void;
  select(id: string | null): void;
  submit(): Promise<void>;
  cancel(id: string): Promise<void>;
  loadResult(id: string): Promise<void>;
  remove(id: string): void;
}

const sockets = new Map<string, () => void>();
let clientCache: { key: string; c: ApiClient } | null = null;

function describe(e: unknown): string {
  if (e instanceof ApiError) {
    const body = e.body as { detail?: unknown } | undefined;
    const d = body?.detail;
    if (e.status === 409) return "Вже є активна задача для цього користувача — дочекайтесь завершення або скасуйте її.";
    if (e.status === 422 && d && typeof d === "object" && "ok" in d) {
      const v = d as StlValidation;
      return `STL не пройшов валідацію: ${(v.errors ?? []).join("; ") || "невідома помилка"} (відкритих ребер: ${v.open_edges ?? 0}, неманіфолдних: ${v.non_manifold_edges ?? 0}).`;
    }
    return `HTTP ${e.status}${d ? `: ${typeof d === "string" ? d : JSON.stringify(d)}` : ""}`;
  }
  if (e instanceof TypeError) return "Сервер недоступний (мережева помилка/CORS). Перевірте адресу API.";
  return e instanceof Error ? e.message : String(e);
}

export const useServerStore = create<ServerState>((set, get) => {
  const p = load();
  const client = (): ApiClient => {
    const { baseUrl, userId } = get();
    const key = `${baseUrl}|${userId}`;
    if (clientCache?.key !== key) clientCache = { key, c: createApiClient({ baseUrl, userId }) };
    return clientCache.c;
  };
  const patchRun = (id: string, f: (r: ServerRun) => ServerRun): void =>
    set({ runs: get().runs.map((r) => (r.id === id ? f(r) : r)) });

  function onEvent(e: RunEvent): void {
    patchRun(e.run_id, (r) => {
      const residuals = { ...r.residuals };
      for (const [k, v] of Object.entries(e.residuals ?? {})) residuals[k] = [...(residuals[k] ?? []), [e.step, v]];
      const forces = e.cd != null && e.cl != null ? [...r.forces, { step: e.step, cd: e.cd, cl: e.cl }] : r.forces;
      return {
        ...r, status: e.status, stage: e.stage ?? r.stage, progress: e.progress, step: e.step, residuals, forces,
        logTail: e.log_tail?.length ? e.log_tail : r.logTail, error: e.error ?? r.error,
      };
    });
    if (isTerminal(e.status)) {
      sockets.get(e.run_id)?.();
      sockets.delete(e.run_id);
      if (e.status === "done") void get().loadResult(e.run_id);
    }
  }

  function connect(id: string): void {
    sockets.get(id)?.();
    sockets.set(
      id,
      subscribeRun(toWsUrl(get().baseUrl), id, {
        onEvent,
        onError: () => set({ message: { kind: "error", text: "WebSocket: помилка з'єднання (стан можна оновити вручну)." } }),
      }),
    );
  }

  return {
    ...p,
    runs: [],
    selectedId: null,
    busy: false,
    message: null,

    setBaseUrl(baseUrl) {
      set({ baseUrl, projectId: null });
      save({ baseUrl, userId: get().userId, projectId: null });
    },

    select: (selectedId) => set({ selectedId }),

    async submit() {
      const sim = useSimStore.getState();
      const c = client();
      set({ busy: true, message: null });
      try {
        let projectId = get().projectId;
        if (!projectId) {
          projectId = (await c.createProject({ name: "AeroTunnel Web", description: "" })).id ?? null;
          set({ projectId });
          save({ baseUrl: get().baseUrl, userId: get().userId, projectId });
        }
        if (!projectId) throw new Error("Сервер не повернув id проєкту");
        let geometry = sim.caseDef.geometry;
        if (geometry.kind === "mesh") {
          const m = sim.model;
          if (!m) throw new Error("Немає локальної моделі для завантаження");
          if (m.format !== "stl") throw new Error("Сервер приймає лише STL для розрахунку OpenFOAM.");
          const up = await c.createGeometry({ project_id: projectId, name: m.name, format: "stl", size_bytes: m.bytes.byteLength });
          await uploadToPresignedUrl(up, m.bytes.slice(0));
          const g = await c.completeGeometryUpload(up.geometry.id ?? "");
          geometry = { kind: "mesh", geometry_id: g.id ?? up.geometry.id ?? "", scale: geometry.scale ?? 1 };
        }
        const caseBody: CaseCreate = { ...sim.caseDef, geometry, solver: { ...DEFAULT_SOLVER, ...sim.caseDef.solver, backend: "openfoam" } };
        const cs = await c.createCase(projectId, caseBody);
        const run = await c.createRun(cs.id ?? "", { backend: "openfoam" });
        const rid = run.id ?? "";
        const view: ServerRun = {
          id: rid, caseId: cs.id ?? "", name: sim.caseDef.name, status: run.status ?? "queued", stage: run.stage ?? null,
          progress: run.progress ?? 0, step: run.step ?? 0, residuals: {}, forces: [], logTail: [], error: null, result: null,
          caseDef: caseBody, createdAt: Date.now(),
        };
        set({ runs: [view, ...get().runs], selectedId: rid });
        connect(rid);
      } catch (e) {
        set({ message: { kind: "error", text: describe(e) } });
      } finally {
        set({ busy: false });
      }
    },

    async cancel(id) {
      try {
        const r = await client().cancelRun(id);
        patchRun(id, (x) => ({ ...x, status: r.status ?? "cancelled" }));
        sockets.get(id)?.();
        sockets.delete(id);
      } catch (e) {
        set({ message: { kind: "error", text: describe(e) } });
      }
    },

    async loadResult(id) {
      try {
        const result = await client().getRunResult(id);
        patchRun(id, (x) => ({ ...x, result }));
      } catch (e) {
        set({ message: { kind: "error", text: describe(e) } });
      }
    },

    remove(id) {
      sockets.get(id)?.();
      sockets.delete(id);
      set({ runs: get().runs.filter((r) => r.id !== id), selectedId: get().selectedId === id ? null : get().selectedId });
    },
  };
});
