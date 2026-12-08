import type { BackendStatus, Scalars, SolverConfig, SolverError, SolverInfo } from "../types";

/** main -> worker */
export type ToWorker =
  | { type: "init"; reqId: number; config: SolverConfig; obstacleMask: Uint8Array | null } // mask: Transferable
  | { type: "start" }
  | { type: "pause" }
  | { type: "reset" }
  | { type: "setInlet"; uLat: number }
  | { type: "sliceAck" } // main обробив зріз -> можна слати наступний
  | { type: "dispose" };

/** worker -> main */
export type FromWorker =
  | { type: "ready"; reqId: number; info: SolverInfo }
  | { type: "status"; status: BackendStatus }
  | { type: "scalars"; scalars: Scalars }
  // data — Transferable ArrayBuffer (Float32Array.buffer), не JSON
  | { type: "slice"; width: number; height: number; step: number; data: ArrayBuffer }
  | { type: "error"; reqId?: number; error: SolverError; fatal: boolean };
