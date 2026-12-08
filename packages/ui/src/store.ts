import { create } from "zustand";
import {
  U_LAT_MAX,
  caseToSolverPlan,
  defaultCylinderCase,
  hasErrors,
  latticeVelocity,
  machLattice,
  physicalVelocity,
  reynolds,
  type Issue,
  type SolverPlan,
} from "@aero-tunnel/domain";
import type { CaseCreate } from "@aero-tunnel/api-client/types";
import {
  createBackend,
  parseSolverError,
  type BackendStatus,
  type Scalars,
  type SolverBackend,
  type SolverError,
  type VelocitySlice,
} from "@aero-tunnel/solver-backend";

export type RunStatus = BackendStatus;

export interface SimState {
  caseDef: CaseCreate;
  status: RunStatus;
  scalars: Scalars | null;
  error: SolverError | null;
  /** Попередження/помилки валідації поточного кейсу. */
  issues: Issue[];
  /** План, з яким ініціалізовано ядро (dt, dx зафіксовані до перезапуску). */
  plan: SolverPlan | null;
  /** Параметри змінено після ініціалізації — потрібен перезапуск ядра. */
  needsInit: boolean;
  webgpuAvailable: boolean;

  setCase(patch: (c: CaseCreate) => CaseCreate): void;
  setInletVelocity(u: number): void;
  start(): Promise<void>;
  pause(): void;
  reset(): Promise<void>;
  dispose(): void;
  /** Підписка на зрізи поля (гарячі дані не потрапляють у zustand). */
  subscribeSlice(cb: (s: VelocitySlice) => void): () => void;
}

// ---- Поза React-станом: бекенд і слухачі зрізів ----
let backend: SolverBackend | null = null;
const sliceListeners = new Set<(s: VelocitySlice) => void>();
let lastSlice: VelocitySlice | null = null;

const hasWebGpu = (): boolean => typeof navigator !== "undefined" && "gpu" in navigator;

export const useSimStore = create<SimState>((set, get) => {
  async function initialize(): Promise<boolean> {
    backend?.dispose();
    backend = null;
    const plan = caseToSolverPlan(get().caseDef);
    set({ issues: plan.issues, error: null, scalars: null });
    if (hasErrors(plan.issues)) return false;
    if (!hasWebGpu()) {
      set({
        status: "error",
        error: { kind: "WebGpuUnavailable", message: "WebGPU недоступний у цьому браузері. Використайте Chrome/Edge 113+ або десктопну версію." },
      });
      return false;
    }
    const b = createBackend("wasm");
    backend = b;
    b.onStatus((status) => {
      if (backend === b) set({ status });
    });
    b.onScalars((scalars) => {
      if (backend !== b) return;
      set({ scalars });
      const max = get().caseDef.solver?.max_steps;
      if (max && scalars.step >= max && get().status === "running") b.pause();
    });
    b.onSlice((s) => {
      lastSlice = s;
      for (const l of sliceListeners) l(s);
    });
    b.onError((error) => {
      if (backend === b) set({ error });
    });
    set({ status: "initializing" });
    try {
      await b.init({ config: plan.config });
      set({ plan, needsInit: false });
      return true;
    } catch (e) {
      set({ status: "error", error: parseSolverError(e) });
      return false;
    }
  }

  return {
    caseDef: defaultCylinderCase(),
    status: "idle",
    scalars: null,
    error: null,
    issues: caseToSolverPlan(defaultCylinderCase()).issues,
    plan: null,
    needsInit: true,
    webgpuAvailable: hasWebGpu(),

    setCase(patch) {
      const caseDef = patch(get().caseDef);
      set({ caseDef, issues: caseToSolverPlan(caseDef).issues, needsInit: true });
    },

    setInletVelocity(u) {
      const { caseDef, plan, needsInit } = get();
      const next = { ...caseDef, flow: { ...caseDef.flow, inlet_velocity: u } };
      if (plan && backend && !needsInit) {
        // dt, dx зафіксовані при ініціалізації: Re змінюється пропорційно U.
        const uLat = latticeVelocity(u, plan.mapping.dt, plan.mapping.dx);
        backend.setInletVelocity(Math.min(uLat, U_LAT_MAX));
        set({ caseDef: next });
      } else {
        set({ caseDef: next, issues: caseToSolverPlan(next).issues, needsInit: true });
      }
    },

    async start() {
      if (get().status === "running") return;
      if (!backend || get().needsInit || get().status === "error") {
        if (!(await initialize())) return;
      }
      backend?.start();
    },

    pause() {
      backend?.pause();
    },

    async reset() {
      if (!backend || get().needsInit || get().status === "error") {
        await initialize();
      } else {
        backend.pause();
        backend.reset();
        set({ scalars: null });
      }
    },

    dispose() {
      backend?.dispose();
      backend = null;
      set({ status: "idle", needsInit: true });
    },

    subscribeSlice(cb) {
      sliceListeners.add(cb);
      if (lastSlice) cb(lastSlice);
      return () => sliceListeners.delete(cb);
    },
  };
});

/** Живі Re, Ma, u_lat для поточного U (з урахуванням зафіксованих dt, dx, якщо ядро ініціалізовано). */
export function liveMetrics(s: Pick<SimState, "caseDef" | "plan" | "needsInit">): {
  re: number;
  ma: number;
  uLat: number;
  tau: number;
  velocityMax: number;
} {
  const { caseDef, plan, needsInit } = s;
  const U = caseDef.flow.inlet_velocity;
  const re = reynolds(U, caseDef.reference.length, caseDef.flow.kinematic_viscosity);
  if (plan && !needsInit) {
    const uLat = latticeVelocity(U, plan.mapping.dt, plan.mapping.dx);
    return {
      re,
      ma: machLattice(uLat),
      uLat,
      tau: plan.mapping.tau,
      velocityMax: physicalVelocity(U_LAT_MAX, plan.mapping.dt, plan.mapping.dx),
    };
  }
  const p = caseToSolverPlan(caseDef).mapping;
  return { re, ma: p.ma, uLat: p.uLat, tau: p.tau, velocityMax: 0.15 };
}
