import { Emitter, parseSolverError } from "../types";
import type {
  BackendCapabilities, BackendStatus, GeometryInfo, LoadGeometryOptions, ParticleFrame, ParticleOptions, Scalars,
  SliceFrame, SliceRequest, SolverBackend, SolverError, SolverInfo, SolverInitOptions, Unsubscribe,
} from "../types";
import { parseParticles, parseSlice } from "./protocol";

/**
 * Міст до нативного потоку симуляції (apps/desktop/src-tauri).
 * `@tauri-apps/api` вантажиться ЛИШЕ динамічно (lazy-чанки) — у вебовий бандл не потрапляє.
 *
 * Одиниці полів ті самі, що й у WASM-шляху: ядро віддає решіткові значення (швидкість не ділиться на uInlet),
 * нормування робить UI (`fieldScaleFor`). Зрізи/частинки розбираються без копіювання (view на ArrayBuffer).
 * `releaseGeometry` — no-op: модель в Rust лишається до наступного `loadGeometry`.
 * `setSliceRequest(null)` лише відкидає кадри на клієнті (нативний потік зрізів не зупиняється).
 */

type InvokeFn = (cmd: string, args?: Record<string, unknown> | Uint8Array, opts?: { headers: Record<string, string> }) => Promise<unknown>;
interface ChannelLike { onmessage: (data: ArrayBuffer) => void }
interface Core {
  invoke: InvokeFn;
  newChannel(): ChannelLike;
}

type StateEvent =
  | {
      state: "ready"; nx: number; ny: number; nz: number; allocatedBytes: number; placementScale?: number;
      warnings?: string[];
    }
  | { state: "running" | "paused" | "error" | "disposed" };

/** `sim://stats`: скаляри ядра; `reCell`/`trtRisk` відсутні у старих збірках оболонки. */
type StatsEvent = Omit<Scalars, "reCell" | "trtRisk"> & Partial<Pick<Scalars, "reCell" | "trtRisk">>;

export function scalarsFromEvent(e: StatsEvent): Scalars {
  return { ...e, reCell: e.reCell ?? 0, trtRisk: e.trtRisk ?? false };
}

interface GeometryInfoDto {
  triangles: number; aabbMin: [number, number, number]; aabbMax: [number, number, number]; size: [number, number, number];
  length: number; frontalArea: number; volume: number; closed: boolean; openEdges: number; nonManifoldEdges: number;
  orientationConflicts: number; degenerateTriangles: number;
}

interface GpuInfoDto { adapter: string; backend: string; vramBytes: number; maxCells: number }

export function geometryInfoFromDto(d: GeometryInfoDto): GeometryInfo {
  return {
    triangles: d.triangles,
    aabb: { min: d.aabbMin, max: d.aabbMax },
    size: d.size,
    length: d.length,
    frontalArea: d.frontalArea,
    volume: d.volume,
    closed: d.closed,
    openEdges: d.openEdges,
    nonManifoldEdges: d.nonManifoldEdges,
    orientationConflicts: d.orientationConflicts,
    degenerateTriangles: d.degenerateTriangles,
  };
}

const sameReq = (a: SliceRequest, b: SliceRequest): boolean => a.axis === b.axis && a.index === b.index && a.field === b.field;

export class TauriBackend implements SolverBackend {
  readonly kind = "tauri" as const;
  status: BackendStatus = "idle";

  private core: Promise<Core> | null = null;
  private unlisten: Array<() => void> = [];
  private scalars = new Emitter<Scalars>();
  private slices = new Emitter<SliceFrame>();
  private particleFrames = new Emitter<ParticleFrame>();
  private statuses = new Emitter<BackendStatus>();
  private errors = new Emitter<SolverError>();
  private pendingInit: { resolve: (i: SolverInfo) => void; reject: (e: SolverError) => void } | null = null;
  private sliceReq: SliceRequest | null = null;
  private particles: ParticleOptions = { enabled: false };
  private caps: Promise<BackendCapabilities> | null = null;
  private displayMesh: Float32Array | null = null;

  private setStatus(s: BackendStatus): void {
    if (this.status === s || this.status === "disposed") return;
    this.status = s;
    this.statuses.emit(s);
  }

  private loadCore(): Promise<Core> {
    this.core ??= (async (): Promise<Core> => {
      const [api, ev] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
      this.unlisten.push(
        await ev.listen<StatsEvent>("sim://stats", (e) => this.scalars.emit(scalarsFromEvent(e.payload))),
        await ev.listen<{ kind: string; message: string }>("sim://error", (e) => this.handleError(parseSolverError(e.payload))),
        await ev.listen<StateEvent>("sim://state", (e) => this.onState(e.payload)),
      );
      return {
        invoke: api.invoke as InvokeFn,
        newChannel: () => new api.Channel<ArrayBuffer>() as unknown as ChannelLike,
      };
    })();
    return this.core;
  }

  private handleError(error: SolverError): void {
    this.errors.emit(error);
    this.pendingInit?.reject(error);
    this.pendingInit = null;
  }

  private onState(s: StateEvent): void {
    switch (s.state) {
      case "ready": {
        this.setStatus("ready");
        this.pendingInit?.resolve({
          nx: s.nx, ny: s.ny, nz: s.nz, memoryBytes: s.allocatedBytes,
          ...(s.placementScale !== undefined ? { placementScale: s.placementScale } : {}),
          warnings: s.warnings ?? [],
        });
        this.pendingInit = null;
        // Застосувати запити, зроблені до init (нативний потік стартує з xy/z=nz/2/speed).
        if (this.sliceReq) this.fire("set_slice", { request: this.sliceReq });
        if (this.particles.enabled || this.particles.maxCount !== undefined) this.sendParticles();
        break;
      }
      case "running":
      case "paused":
        this.setStatus(s.state);
        break;
      case "error":
        this.setStatus("error");
        break;
      case "disposed":
        break;
    }
  }

  private async call<T>(cmd: string, args?: Record<string, unknown> | Uint8Array, opts?: { headers: Record<string, string> }): Promise<T> {
    const core = await this.loadCore();
    try {
      return (await core.invoke(cmd, args, opts)) as T;
    } catch (e) {
      throw parseSolverError(e);
    }
  }

  /** Команда без очікування результату; помилка — у onError. */
  private fire(cmd: string, args?: Record<string, unknown>): void {
    if (this.status === "disposed") return;
    this.call(cmd, args).catch((e: SolverError) => this.errors.emit(e));
  }

  capabilities(): Promise<BackendCapabilities> {
    this.caps ??= (async (): Promise<BackendCapabilities> => {
      const base: BackendCapabilities = {
        kind: "tauri", available: false, maxCells: null, maxBufferBytes: null, adapterName: null,
        geometryParsing: true, particles: true, sliceFormats: ["f32", "f16"],
      };
      try {
        const g = await this.call<GpuInfoDto>("get_gpu_info");
        return { ...base, available: true, maxCells: g.maxCells, maxBufferBytes: g.vramBytes, adapterName: g.adapter };
      } catch {
        return base;
      }
    })();
    return this.caps;
  }

  async loadGeometry(data: ArrayBuffer, opts: LoadGeometryOptions = {}): Promise<GeometryInfo> {
    const headers: Record<string, string> = {
      "x-file-name": opts.format ? `model.${opts.format}` : "model",
      "x-z-up": opts.zUp ? "1" : "0",
      "x-alpha": String(opts.alphaDeg ?? 0),
      "x-beta": String(opts.betaDeg ?? 0),
    };
    if (opts.format) headers["x-format"] = opts.format;
    const dto = await this.call<GeometryInfoDto>("load_geometry_bytes", new Uint8Array(data), { headers });
    this.displayMesh = null;
    if (opts.displayMesh) {
      // Меш уже розібрано в Rust: забираємо позиції вершин сирими байтами (без JSON), без повторного парсингу в UI.
      const buf = await this.call<ArrayBuffer>("take_display_mesh");
      this.displayMesh = new Float32Array(buf);
    }
    return geometryInfoFromDto(dto);
  }

  takeDisplayMesh(): Float32Array | null {
    const m = this.displayMesh;
    this.displayMesh = null;
    return m;
  }

  releaseGeometry(): void {
    /* модель лишається в Rust до наступного loadGeometry (див. шапку файлу) */
  }

  async init(opts: SolverInitOptions): Promise<SolverInfo> {
    this.setStatus("initializing");
    const { config } = opts;
    const obstacle = opts.obstacle ?? null;
    const dto: Record<string, unknown> = { ...config };
    try {
      const core = await this.loadCore();
      switch (obstacle?.kind) {
        case "sphere":
          dto["sphere"] = { cx: obstacle.cx, cy: obstacle.cy, cz: obstacle.cz, r: obstacle.r };
          break;
        case "cylinder":
          dto["cylinder"] = { cx: obstacle.cx, cy: obstacle.cy, r: obstacle.r, z0: obstacle.z0, z1: obstacle.z1 };
          break;
        case "mask": {
          const m = obstacle.mask;
          await this.call("load_obstacle_mask", new Uint8Array(m.buffer, m.byteOffset, m.byteLength), { headers: {} });
          dto["useStoredMask"] = true;
          break;
        }
        case "geometry":
          dto["geometry"] = { lengthCells: obstacle.lengthCells, centerCells: obstacle.center };
          break;
        default:
          throw { kind: "InvalidConfig", message: "obstacle не задано" } satisfies SolverError;
      }
      this.pendingInit?.reject({ kind: "Internal", message: "init скасовано новішим init" });
      const info = new Promise<SolverInfo>((resolve, reject) => {
        this.pendingInit = { resolve, reject };
      });
      const slices = core.newChannel();
      slices.onmessage = (buf) => {
        try {
          const f = parseSlice(buf);
          if (this.sliceReq && sameReq(this.sliceReq, f)) this.slices.emit(f);
        } catch (err) {
          this.errors.emit({ kind: "Readback", message: err instanceof Error ? err.message : String(err) });
        }
      };
      const particles = core.newChannel();
      particles.onmessage = (buf) => {
        try {
          if (this.particles.enabled) this.particleFrames.emit(parseParticles(buf));
        } catch (err) {
          this.errors.emit({ kind: "Readback", message: err instanceof Error ? err.message : String(err) });
        }
      };
      await this.call("init_simulation", { config: dto, slices, particles });
      return await info;
    } catch (e) {
      this.setStatus("error");
      throw parseSolverError(e);
    }
  }

  start(): void { this.fire("start"); }
  pause(): void { this.fire("pause"); }
  reset(): void { this.fire("reset"); }
  setInletVelocity(uLat: number): void { this.fire("set_params", { params: { inletVelocity: uLat } }); }
  setAngles(alphaDeg: number, betaDeg: number): void {
    this.fire("set_params", { params: { angleOfAttackDeg: alphaDeg, sideslipDeg: betaDeg } });
  }

  setSliceRequest(req: SliceRequest | null): void {
    this.sliceReq = req;
    if (req && (this.status === "ready" || this.status === "running" || this.status === "paused")) {
      this.fire("set_slice", { request: req });
    }
  }

  setParticles(opts: ParticleOptions): void {
    this.particles = opts;
    if (this.status === "ready" || this.status === "running" || this.status === "paused") this.sendParticles();
  }

  private sendParticles(): void {
    this.fire("set_particles", {
      enabled: this.particles.enabled,
      ...(this.particles.maxCount !== undefined ? { maxCount: this.particles.maxCount } : {}),
    });
  }

  onScalars(cb: (s: Scalars) => void): Unsubscribe { return this.scalars.on(cb); }
  onSlice(cb: (s: SliceFrame) => void): Unsubscribe { return this.slices.on(cb); }
  onParticles(cb: (p: ParticleFrame) => void): Unsubscribe { return this.particleFrames.on(cb); }
  onStatus(cb: (s: BackendStatus) => void): Unsubscribe { return this.statuses.on(cb); }
  onError(cb: (e: SolverError) => void): Unsubscribe { return this.errors.on(cb); }

  dispose(): void {
    if (this.status === "disposed") return;
    this.fire("dispose");
    this.pendingInit?.reject({ kind: "Worker", message: "Backend disposed" });
    this.pendingInit = null;
    // Слухачів знімаємо після того, як dispose відправлено (core вже завантажено або ні — тоді знімати нічого).
    const un = this.unlisten;
    this.unlisten = [];
    setTimeout(() => { for (const u of un) u(); }, 500);
    this.status = "disposed";
  }
}
