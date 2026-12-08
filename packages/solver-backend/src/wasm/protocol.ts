import type {
  BackendStatus, GeometryInfo, LoadGeometryOptions, ObstacleSpec, ParticleOptions, Scalars, SliceAxis, SliceField,
  SliceRequest, SolverConfig, SolverError, SolverInfo,
} from "../types";

/**
 * Протокол main <-> Web Worker. Великі масиви (`bytes`, `mask`, `data`) — Transferable ArrayBuffer, без JSON.
 * Запити з `reqId` отримують рівно одну відповідь (`*Ready`/`geometryLoaded`/`error` з тим самим reqId).
 */

/** main -> worker */
export type ToWorker =
  | { type: "loadGeometry"; reqId: number; bytes: ArrayBuffer; opts: LoadGeometryOptions } // bytes: Transferable
  | { type: "releaseGeometry" }
  | { type: "init"; reqId: number; config: SolverConfig; obstacle: ObstacleSpec | null } // obstacle.mask.buffer: Transferable
  | { type: "start" }
  | { type: "pause" }
  | { type: "reset" }
  | { type: "setInlet"; uLat: number }
  | { type: "setAngles"; alphaDeg: number; betaDeg: number }
  | { type: "setSlice"; req: SliceRequest | null }
  | { type: "setParticles"; opts: ParticleOptions }
  | { type: "ack"; what: "slice" | "particles" } // main обробив кадр -> можна слати наступний
  | { type: "dispose" };

/** worker -> main */
export type FromWorker =
  // positions — Transferable ArrayBuffer Float32Array (9 float на трикутник, Y-up), лише з `displayMesh: true`
  | { type: "geometryLoaded"; reqId: number; info: GeometryInfo; positions?: ArrayBuffer }
  | { type: "ready"; reqId: number; info: SolverInfo }
  | { type: "status"; status: BackendStatus }
  | { type: "scalars"; scalars: Scalars }
  // data — Transferable ArrayBuffer (Float32Array для "f32", Uint16Array-біти для "f16")
  | {
      type: "slice";
      axis: SliceAxis;
      index: number;
      field: SliceField;
      width: number;
      height: number;
      step: number;
      format: "f32" | "f16";
      data: ArrayBuffer;
    }
  // data — Transferable ArrayBuffer Float32Array, stride 4 [x, y, z, age]
  | { type: "particles"; count: number; step: number; data: ArrayBuffer }
  | { type: "error"; reqId?: number; error: SolverError; fatal: boolean };
