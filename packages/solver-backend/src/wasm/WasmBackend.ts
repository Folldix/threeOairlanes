import { parseSolverError } from "../types";
import type {
  BackendStatus, Scalars, SolverBackend, SolverError, SolverInfo, SolverInitOptions, Unsubscribe, VelocitySlice,
} from "../types";
import type { FromWorker, ToWorker } from "./protocol";

class Emitter<T> {
  private subs = new Set<(v: T) => void>();
  on(cb: (v: T) => void): Unsubscribe {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  emit(v: T): void {
    for (const cb of this.subs) cb(v);
  }
}

/** Ядро в module Web Worker; головний потік лише пересилає повідомлення. */
export class WasmBackend implements SolverBackend {
  readonly kind = "wasm" as const;
  status: BackendStatus = "idle";

  private worker: Worker | null = null;
  private reqId = 0;
  private pending = new Map<number, { resolve: (i: SolverInfo) => void; reject: (e: SolverError) => void }>();
  private scalars = new Emitter<Scalars>();
  private slices = new Emitter<VelocitySlice>();
  private statuses = new Emitter<BackendStatus>();
  private errors = new Emitter<SolverError>();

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
    this.worker?.postMessage(msg, transfer);
  }

  private setStatus(s: BackendStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.statuses.emit(s);
  }

  private rejectAll(e: SolverError): void {
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private handle(m: FromWorker): void {
    if (this.status === "disposed") return;
    switch (m.type) {
      case "ready": {
        this.pending.get(m.reqId)?.resolve(m.info);
        this.pending.delete(m.reqId);
        break;
      }
      case "status":
        this.setStatus(m.status);
        break;
      case "scalars":
        this.scalars.emit(m.scalars);
        break;
      case "slice":
        this.slices.emit({ width: m.width, height: m.height, step: m.step, data: new Float32Array(m.data) });
        this.post({ type: "sliceAck" });
        break;
      case "error": {
        if (m.reqId !== undefined) {
          this.pending.get(m.reqId)?.reject(m.error);
          this.pending.delete(m.reqId);
        }
        this.errors.emit(m.error);
        break;
      }
    }
  }

  init(opts: SolverInitOptions): Promise<SolverInfo> {
    const w = this.ensureWorker();
    const id = ++this.reqId;
    return new Promise<SolverInfo>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const mask = opts.obstacleMask ?? null;
      w.postMessage(
        { type: "init", reqId: id, config: opts.config, obstacleMask: mask } satisfies ToWorker,
        mask ? [mask.buffer] : [],
      );
    }).catch((e: unknown) => {
      throw (e as SolverError).kind ? (e as SolverError) : parseSolverError(e);
    });
  }

  start(): void { this.post({ type: "start" }); }
  pause(): void { this.post({ type: "pause" }); }
  reset(): void { this.post({ type: "reset" }); }
  setInletVelocity(uLat: number): void { this.post({ type: "setInlet", uLat }); }

  onScalars(cb: (s: Scalars) => void): Unsubscribe { return this.scalars.on(cb); }
  onSlice(cb: (s: VelocitySlice) => void): Unsubscribe { return this.slices.on(cb); }
  onStatus(cb: (s: BackendStatus) => void): Unsubscribe { return this.statuses.on(cb); }
  onError(cb: (e: SolverError) => void): Unsubscribe { return this.errors.on(cb); }

  dispose(): void {
    this.post({ type: "dispose" });
    this.rejectAll({ kind: "Worker", message: "Backend disposed" });
    // Дати воркеру час звільнити GPU-ресурси (self.close() у воркері); страховка — terminate.
    const w = this.worker;
    this.worker = null;
    if (w) setTimeout(() => w.terminate(), 500);
    this.status = "disposed";
  }
}
