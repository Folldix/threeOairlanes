import type {
  BackendStatus, Scalars, SolverBackend, SolverError, SolverErrorKind, SolverInfo, SolverInitOptions,
  Unsubscribe, VelocitySlice,
} from "../types";

/**
 * Міст до нативного потоку симуляції (apps/desktop/src-tauri).
 * `@tauri-apps/api` вантажиться ЛИШЕ динамічно в `init()` — у вебовий бандл не потрапляє.
 *
 * Обмеження: Rust-оболонка поки приймає лише циліндр (`config.cylinder`);
 * довільна `obstacleMask` не підтримується (потрібна окрема бінарна команда) — повертаємо InvalidConfig.
 * Поля `collision`, `yBoundary`, `charLengthCells` Rust зараз ігнорує (char = 2r).
 */

type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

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

export const SLICE_MAGIC = 0x434c5341; // "ASLC" LE
export const SLICE_HEADER_LEN = 24;

/** Розбір бінарного зрізу без копіювання: `data` — view на той самий ArrayBuffer. */
export function parseSlice(buf: ArrayBuffer): VelocitySlice {
  if (buf.byteLength < SLICE_HEADER_LEN) throw new Error("slice: коротший за заголовок");
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== SLICE_MAGIC) throw new Error("slice: невірний magic");
  const version = dv.getUint16(4, true);
  const kind = dv.getUint16(6, true);
  if (version !== 1 || kind !== 1) throw new Error(`slice: непідтримувана версія/тип ${version}/${kind}`);
  const width = dv.getUint32(8, true);
  const height = dv.getUint32(12, true);
  const step = Number(dv.getBigUint64(16, true));
  const len = width * height * 2;
  if (buf.byteLength < SLICE_HEADER_LEN + len * 4) throw new Error("slice: обрізані дані");
  return { width, height, step, data: new Float32Array(buf, SLICE_HEADER_LEN, len) };
}

type StateEvent =
  | { state: "ready"; nx: number; ny: number; sliceWidth: number; sliceHeight: number }
  | { state: "running" | "paused" | "disposed" };

interface RustError { kind: string; message: string }

const KNOWN: readonly SolverErrorKind[] = [
  "AdapterUnavailable", "DeviceLost", "Gpu", "InvalidConfig", "NonFinite", "Diverged", "Readback",
];
const toError = (e: RustError): SolverError => ({
  kind: (KNOWN as readonly string[]).includes(e.kind) ? (e.kind as SolverErrorKind) : "Unknown",
  message: e.message,
});


export class TauriBackend implements SolverBackend {
  readonly kind = "tauri" as const;
  status: BackendStatus = "idle";

  private core: { invoke: InvokeFn } | null = null;
  private unlisten: Array<() => void> = [];
  private scalars = new Emitter<Scalars>();
  private slices = new Emitter<VelocitySlice>();
  private statuses = new Emitter<BackendStatus>();
  private errors = new Emitter<SolverError>();
  private pendingInit: { resolve: (i: SolverInfo) => void; reject: (e: SolverError) => void } | null = null;

  private setStatus(s: BackendStatus): void {
    if (this.status === s || this.status === "disposed") return;
    this.status = s;
    this.statuses.emit(s);
  }

  private fail(error: SolverError): void {
    this.pendingInit?.reject(error);
    this.pendingInit = null;
    this.errors.emit(error);
  }

  async init(opts: SolverInitOptions): Promise<SolverInfo> {
    const { config } = opts;
    if (!config.cylinder || opts.obstacleMask) {
      const e: SolverError = {
        kind: "InvalidConfig",
        message: "TauriBackend наразі підтримує лише циліндр (config.cylinder); obstacleMask не підтримується",
      };
      this.errors.emit(e);
      throw e;
    }
    this.setStatus("initializing");
    try {
      const [core, ev] = await Promise.all([
        import("@tauri-apps/api/core"),
        import("@tauri-apps/api/event"),
      ]);
      this.core = core;
      this.cleanup();
      this.unlisten.push(
        await ev.listen<Scalars>("sim://stats", (e) => this.scalars.emit(e.payload)),
        await ev.listen<RustError>("sim://error", (e) => {
          this.setStatus("error");
          this.fail(toError(e.payload));
        }),
        await ev.listen<StateEvent>("sim://state", (e) => this.onState(e.payload)),
      );
      const channel = new core.Channel<ArrayBuffer>();
      channel.onmessage = (buf) => {
        try {
          this.slices.emit(parseSlice(buf));
        } catch (err) {
          this.errors.emit({ kind: "Readback", message: err instanceof Error ? err.message : String(err) });
        }
      };
      const info = new Promise<SolverInfo>((resolve, reject) => {
        this.pendingInit = { resolve, reject };
      });
      await core.invoke("init_simulation", {
        config: {
          nx: config.nx,
          ny: config.ny,
          nuLattice: config.nuLattice,
          uInlet: config.uInlet,
          cylinder: config.cylinder,
          forceReadbackInterval: config.forceReadbackInterval,
          sliceStride: config.sliceStride,
        },
        slices: channel,
      });
      return await info;
    } catch (e) {
      this.setStatus("error");
      if (typeof e === "object" && e !== null && "kind" in e) throw e;
      const err: SolverError = { kind: "Unknown", message: e instanceof Error ? e.message : String(e) };
      this.errors.emit(err);
      throw err;
    }
  }

  private onState(s: StateEvent): void {
    switch (s.state) {
      case "ready":
        this.setStatus("ready");
        this.pendingInit?.resolve({
          nx: s.nx, ny: s.ny, nz: 1, sliceWidth: s.sliceWidth, sliceHeight: s.sliceHeight,
        });
        this.pendingInit = null;
        break;
      case "running":
      case "paused":
        this.setStatus(s.state);
        break;
      case "disposed":
        break;
    }
  }

  private call(cmd: string, args?: Record<string, unknown>): void {
    this.core?.invoke(cmd, args).catch((e: unknown) => {
      this.errors.emit({ kind: "Unknown", message: e instanceof Error ? e.message : String(e) });
    });
  }

  start(): void { this.call("start"); }
  pause(): void { this.call("pause"); }
  reset(): void { this.call("reset"); }
  setInletVelocity(uLat: number): void { this.call("set_params", { params: { inletVelocity: uLat } }); }

  onScalars(cb: (s: Scalars) => void): Unsubscribe { return this.scalars.on(cb); }
  onSlice(cb: (s: VelocitySlice) => void): Unsubscribe { return this.slices.on(cb); }
  onStatus(cb: (s: BackendStatus) => void): Unsubscribe { return this.statuses.on(cb); }
  onError(cb: (e: SolverError) => void): Unsubscribe { return this.errors.on(cb); }

  private cleanup(): void {
    for (const u of this.unlisten) u();
    this.unlisten = [];
  }

  dispose(): void {
    this.call("pause");
    this.cleanup();
    this.pendingInit?.reject({ kind: "Worker", message: "Backend disposed" });
    this.pendingInit = null;
    this.core = null;
    this.status = "disposed";
  }
}
