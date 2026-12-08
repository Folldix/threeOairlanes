import { Emitter, parseSolverError } from "../types";
import type {
  BackendCapabilities, BackendStatus, GeometryInfo, LoadGeometryOptions, ObstacleSpec, ParticleFrame, ParticleOptions,
  Scalars, SliceFrame, SliceRequest, SolverBackend, SolverError, SolverInfo, SolverInitOptions, Unsubscribe,
} from "../types";
import type { FromWorker, ToWorker } from "./protocol";

/** Мінімальні типи WebGPU (пакет @webgpu/types не підключаємо). */
interface GpuAdapterLike {
  limits: { maxStorageBufferBindingSize: number; maxBufferSize: number };
  info?: { description?: string; vendor?: string; architecture?: string; device?: string };
}
interface NavigatorGpuLike {
  requestAdapter(): Promise<GpuAdapterLike | null>;
}

const BYTES_PER_CELL_BINDING = 76; // 19 * 4

/** Ядро в module Web Worker; головний потік лише пересилає повідомлення. */
export class WasmBackend implements SolverBackend {
  readonly kind = "wasm" as const;
  status: BackendStatus = "idle";

  private worker: Worker | null = null;
  private reqId = 0;
  private pending = new Map<number, { resolve: (v: never) => void; reject: (e: SolverError) => void }>();
  private scalars = new Emitter<Scalars>();
  private slices = new Emitter<SliceFrame>();
  private particleFrames = new Emitter<ParticleFrame>();
  private statuses = new Emitter<BackendStatus>();
  private errors = new Emitter<SolverError>();
  private caps: Promise<BackendCapabilities> | null = null;
  private displayMesh: Float32Array | null = null;

  /** Ліміти адаптера з головного потоку (запит адаптера легкий і не блокує UI). */
  capabilities(): Promise<BackendCapabilities> {
    this.caps ??= (async (): Promise<BackendCapabilities> => {
      const base: BackendCapabilities = {
        kind: "wasm", available: false, maxCells: null, maxBufferBytes: null, adapterName: null,
        geometryParsing: true, particles: true, sliceFormats: ["f32", "f16"],
      };
      const gpu = (typeof navigator !== "undefined" ? (navigator as unknown as { gpu?: NavigatorGpuLike }).gpu : undefined);
      if (!gpu) return base;
      try {
        const a = await gpu.requestAdapter();
        if (!a) return base;
        const bytes = Math.min(a.limits.maxStorageBufferBindingSize, a.limits.maxBufferSize);
        return {
          ...base,
          available: true,
          maxCells: Math.floor(bytes / BYTES_PER_CELL_BINDING),
          maxBufferBytes: bytes,
          adapterName: a.info?.description || a.info?.device || a.info?.vendor || null,
        };
      } catch {
        return base;
      }
    })();
    return this.caps;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<FromWorker>) => this.handle(ev.data);
    w.onerror = (ev) => {
      const error: SolverError = { kind: "Worker", message: ev.message || "Помилка Web Worker" };
      this.setStatus("error");
      this.rejectAll(error);
      this.errors.emit(error);
    };
    this.worker = w;
    return w;
  }

  private post(msg: ToWorker, transfer: Transferable[] = []): void {
    if (this.status === "disposed") return;
    this.ensureWorker().postMessage(msg, transfer); // воркер створюється ліниво, перші повідомлення не губляться
  }

  private setStatus(s: BackendStatus): void {
    if (this.status === s || this.status === "disposed") return;
    this.status = s;
    this.statuses.emit(s);
  }

  private rejectAll(e: SolverError): void {
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private settle<T>(reqId: number, v: T): void {
    (this.pending.get(reqId) as { resolve: (v: T) => void } | undefined)?.resolve(v);
    this.pending.delete(reqId);
  }

  private handle(m: FromWorker): void {
    if (this.status === "disposed") return;
    switch (m.type) {
      case "geometryLoaded":
        this.displayMesh = m.positions ? new Float32Array(m.positions) : null;
        this.settle<GeometryInfo>(m.reqId, m.info);
        break;
      case "ready":
        this.settle<SolverInfo>(m.reqId, m.info);
        break;
      case "status":
        this.setStatus(m.status);
        break;
      case "scalars":
        this.scalars.emit(m.scalars);
        break;
      case "slice": {
        const data = m.format === "f16" ? new Uint16Array(m.data) : new Float32Array(m.data);
        this.slices.emit({
          axis: m.axis, index: m.index, field: m.field, width: m.width, height: m.height, step: m.step, format: m.format, data,
        });
        this.post({ type: "ack", what: "slice" });
        break;
      }
      case "particles":
        this.particleFrames.emit({ count: m.count, step: m.step, data: new Float32Array(m.data) });
        this.post({ type: "ack", what: "particles" });
        break;
      case "error": {
        if (m.reqId !== undefined) {
          this.pending.get(m.reqId)?.reject(m.error);
          this.pending.delete(m.reqId);
        }
        if (m.reqId === undefined || m.fatal) this.errors.emit(m.error);
        break;
      }
    }
  }

  private request<T>(build: (reqId: number) => { msg: ToWorker; transfer: Transferable[] }): Promise<T> {
    const w = this.ensureWorker();
    const id = ++this.reqId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: never) => void, reject });
      const { msg, transfer } = build(id);
      w.postMessage(msg, transfer);
    }).catch((e: unknown) => {
      throw parseSolverError(e);
    });
  }

  loadGeometry(data: ArrayBuffer, opts: LoadGeometryOptions = {}): Promise<GeometryInfo> {
    return this.request<GeometryInfo>((reqId) => ({
      msg: { type: "loadGeometry", reqId, bytes: data, opts },
      transfer: [data],
    }));
  }

  takeDisplayMesh(): Float32Array | null {
    const m = this.displayMesh;
    this.displayMesh = null;
    return m;
  }

  releaseGeometry(): void { this.post({ type: "releaseGeometry" }); }

  init(opts: SolverInitOptions): Promise<SolverInfo> {
    let obstacle: ObstacleSpec | null = opts.obstacle ?? null;
    const transfer: Transferable[] = [];
    if (obstacle?.kind === "mask") {
      const m = obstacle.mask;
      // Передаємо власний повний буфер: якщо view не покриває ArrayBuffer — копія (інакше відчужили б чужі дані).
      const own = m.byteOffset === 0 && m.byteLength === m.buffer.byteLength && m.buffer instanceof ArrayBuffer ? m : m.slice();
      obstacle = { kind: "mask", mask: own };
      transfer.push(own.buffer as ArrayBuffer);
    }
    return this.request<SolverInfo>((reqId) => ({
      msg: { type: "init", reqId, config: opts.config, obstacle },
      transfer,
    })).catch((e: SolverError) => {
      this.setStatus("error");
      throw e;
    });
  }

  start(): void { this.post({ type: "start" }); }
  pause(): void { this.post({ type: "pause" }); }
  reset(): void { this.post({ type: "reset" }); }
  setInletVelocity(uLat: number): void { this.post({ type: "setInlet", uLat }); }
  setAngles(alphaDeg: number, betaDeg: number): void { this.post({ type: "setAngles", alphaDeg, betaDeg }); }
  setSliceRequest(req: SliceRequest | null): void { this.post({ type: "setSlice", req }); }
  setParticles(opts: ParticleOptions): void { this.post({ type: "setParticles", opts }); }

  onScalars(cb: (s: Scalars) => void): Unsubscribe { return this.scalars.on(cb); }
  onSlice(cb: (s: SliceFrame) => void): Unsubscribe { return this.slices.on(cb); }
  onParticles(cb: (p: ParticleFrame) => void): Unsubscribe { return this.particleFrames.on(cb); }
  onStatus(cb: (s: BackendStatus) => void): Unsubscribe { return this.statuses.on(cb); }
  onError(cb: (e: SolverError) => void): Unsubscribe { return this.errors.on(cb); }

  dispose(): void {
    this.worker?.postMessage({ type: "dispose" } satisfies ToWorker);
    this.rejectAll({ kind: "Worker", message: "Backend disposed" });
    // Дати воркеру час звільнити GPU-ресурси (self.close() у воркері); страховка — terminate.
    const w = this.worker;
    this.worker = null;
    if (w) setTimeout(() => w.terminate(), 500);
    this.status = "disposed";
  }
}
