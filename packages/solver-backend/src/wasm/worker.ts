/// Module worker: єдине місце, де завантажується WASM-ядро (головний потік не рахує і не парсить геометрію).
import wasmInit, { Solver, parseGeometry } from "@aero-tunnel/wasm-pkg";
import {
  parseSolverError, sliceNormalSize,
  type BackendStatus, type GeometryInfo, type LoadGeometryOptions, type ObstacleSpec, type ParticleOptions,
  type SliceRequest, type SolverConfig,
} from "../types";
import type { FromWorker, ToWorker } from "./protocol";

interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
}
const ctx = self as unknown as WorkerScope;

const STEPS_PER_ITER = 8;
/** Скільки порцій кроків може бути в черзі GPU (backpressure всередині `stepAsync`). */
const MAX_IN_FLIGHT = 2;
const STATS_EVERY_MS = 100;
const SLICE_EVERY_MS = 33;
const PARTICLES_EVERY_MS = 50;

let solver: Solver | null = null;
let dims = { nx: 0, ny: 0, nz: 0 };
let wasmReady: Promise<unknown> | null = null;
let running = false;
let loopActive = false;
let disposed = false;
let initGen = 0;
let sliceInFlight = false;
let particlesInFlight = false;
/** Запит змінився (або стан скинуто), а кадр ще не відправлено — для режиму паузи. */
let sliceDirty = false;
let particlesDirty = false;
let sliceReq: SliceRequest | null = null;
let particles: ParticleOptions = { enabled: false };
let sliceFormat: "f32" | "f16" = "f32";
/** Вихідні байти моделі (парсимо наново на кожен init: `place` мутує сітку). */
let geometrySource: { bytes: Uint8Array; opts: LoadGeometryOptions } | null = null;

// Серіалізація: `&mut self` методи Solver (включно з async slice/particles) не можна викликати конкурентно.
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

function setStatus(s: BackendStatus): void {
  ctx.postMessage({ type: "status", status: s });
}

function fail(e: unknown, fatal: boolean, reqId?: number): void {
  if (fatal) running = false;
  const error = parseSolverError(e);
  ctx.postMessage(reqId === undefined ? { type: "error", error, fatal } : { type: "error", reqId, error, fatal });
  if (fatal) setStatus("error");
}

/** Віддає чергу повідомлень (pause/setInlet/ack) між порціями: `stepAsync` чекає GPU лише при повній черзі. */
const yieldToEvents = (): Promise<void> =>
  new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });

/** Гарантує власний, повний ArrayBuffer (не view на пам'ять WASM). */
function ownBuffer(a: Float32Array | Uint16Array): ArrayBuffer {
  const own = a.byteOffset === 0 && a.byteLength === a.buffer.byteLength && a.buffer instanceof ArrayBuffer ? a : a.slice();
  return own.buffer as ArrayBuffer;
}

function emitStats(s: Solver): void {
  const st = s.stats();
  if (!st) return;
  const scalars = {
    step: st.step, cd: st.cd, cl: st.cl, cs: st.cs, fx: st.fx, fy: st.fy, fz: st.fz, mlups: st.mlups,
    reCell: st.reCell, trtRisk: st.trtRisk,
  };
  st.free();
  ctx.postMessage({ type: "scalars", scalars });
}

async function emitSlice(s: Solver, req: SliceRequest): Promise<void> {
  const n = sliceNormalSize(req.axis, dims);
  const index = Math.min(Math.max(Math.round(req.index), 0), Math.max(0, n - 1));
  const [w, h] = s.sliceDims(req.axis);
  const arr = (await s.slice({ axis: req.axis, index, field: req.field })) as Float32Array | Uint16Array;
  const buf = ownBuffer(arr);
  sliceInFlight = true;
  sliceDirty = false;
  ctx.postMessage(
    { type: "slice", axis: req.axis, index, field: req.field, width: w ?? 0, height: h ?? 0, step: s.stepCount(), format: sliceFormat, data: buf },
    [buf],
  );
}

async function emitParticles(s: Solver): Promise<void> {
  const arr = await s.particles(particles.maxCount ?? null);
  const buf = ownBuffer(arr);
  particlesInFlight = true;
  particlesDirty = false;
  ctx.postMessage({ type: "particles", count: arr.length >> 2, step: s.stepCount(), data: buf }, [buf]);
}

async function loop(): Promise<void> {
  if (loopActive) return;
  loopActive = true;
  let lastStats = 0;
  let lastSlice = 0;
  let lastParticles = 0;
  try {
    while (running && solver && !disposed) {
      const s = solver;
      await exclusive(async () => {
        if (!running || s !== solver) return;
        await s.stepAsync(STEPS_PER_ITER, MAX_IN_FLIGHT);
        if (particles.enabled) s.advectParticles(STEPS_PER_ITER);
        const now = performance.now();
        if (sliceReq && !sliceInFlight && now - lastSlice >= SLICE_EVERY_MS) {
          lastSlice = now;
          await emitSlice(s, sliceReq);
        }
        if (particles.enabled && !particlesInFlight && now - lastParticles >= PARTICLES_EVERY_MS) {
          lastParticles = now;
          await emitParticles(s);
        }
        if (now - lastStats >= STATS_EVERY_MS) {
          lastStats = now;
          emitStats(s);
        }
      });
      await yieldToEvents();
    }
  } catch (e) {
    fail(e, true);
  } finally {
    loopActive = false;
  }
}

async function ensureWasm(): Promise<void> {
  wasmReady ??= wasmInit().catch((e: unknown) => {
    wasmReady = null;
    throw e;
  });
  await wasmReady;
}

function parseFromSource(src: { bytes: Uint8Array; opts: LoadGeometryOptions }) {
  const g = parseGeometry(src.bytes, src.opts.format ?? null);
  if (src.opts.zUp) g.zUpToYUp();
  return g;
}

async function handleLoadGeometry(reqId: number, bytes: ArrayBuffer, opts: LoadGeometryOptions): Promise<void> {
  try {
    await ensureWasm();
    const src = { bytes: new Uint8Array(bytes), opts };
    const g = parseFromSource(src);
    try {
      const info = g.geometryInfo(opts.alphaDeg ?? 0, opts.betaDeg ?? 0) as GeometryInfo;
      geometrySource = src;
      if (opts.displayMesh) {
        // Позиції для відображення (Y-up): єдиний парсинг моделі, без другого розбору в main-потоці.
        const buf = ownBuffer(g.positions());
        ctx.postMessage({ type: "geometryLoaded", reqId, info, positions: buf }, [buf]);
      } else {
        ctx.postMessage({ type: "geometryLoaded", reqId, info });
      }
    } finally {
      g.free();
    }
  } catch (e) {
    fail(e, false, reqId);
  }
}

function cylinderMask(c: SolverConfig, o: Extract<ObstacleSpec, { kind: "cylinder" }>): Uint8Array {
  const { nx, ny, nz } = c;
  const m = new Uint8Array(nx * ny * nz);
  const r2 = o.r * o.r;
  const x0 = Math.max(0, Math.floor(o.cx - o.r - 1));
  const x1 = Math.min(nx - 1, Math.ceil(o.cx + o.r + 1));
  const y0 = Math.max(0, Math.floor(o.cy - o.r - 1));
  const y1 = Math.min(ny - 1, Math.ceil(o.cy + o.r + 1));
  for (let z = 0; z < nz; z++) {
    if (z + 0.5 < o.z0 || z + 0.5 > o.z1) continue;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - o.cx;
        const dy = y + 0.5 - o.cy;
        if (dx * dx + dy * dy <= r2) m[x + nx * (y + ny * z)] = 1;
      }
    }
  }
  return m;
}

async function handleInit(reqId: number, config: SolverConfig, obstacle: ObstacleSpec | null): Promise<void> {
  const gen = ++initGen;
  running = false;
  setStatus("initializing");
  try {
    if (!("gpu" in navigator)) {
      throw new Error("[AdapterUnavailable] WebGPU недоступний у цьому браузері/воркері (navigator.gpu відсутній).");
    }
    await ensureWasm();
    // Усю ініціалізацію серіалізуємо: попередній Solver звільняється ДО створення нового,
    // а застарілий (перекритий новішим init) результат відкидається.
    await exclusive(async () => {
      if (disposed) return;
      if (gen !== initGen) {
        ctx.postMessage({ type: "error", reqId, error: { kind: "Internal", message: "init скасовано новішим init" }, fatal: false });
        return;
      }
      solver?.free();
      solver = null;
      let mask: Uint8Array | null = null;
      let placementScale: number | undefined;
      const wasmCfg: Record<string, unknown> = { ...config };
      switch (obstacle?.kind) {
        case "sphere":
          wasmCfg["sphere"] = { cx: obstacle.cx, cy: obstacle.cy, cz: obstacle.cz, r: obstacle.r };
          break;
        case "cylinder":
          mask = cylinderMask(config, obstacle);
          break;
        case "mask":
          mask = obstacle.mask;
          break;
        case "geometry": {
          if (!geometrySource) throw new Error("[InvalidConfig] геометрію не завантажено (loadGeometry)");
          const g = parseFromSource(geometrySource);
          try {
            placementScale = g.place(obstacle.lengthCells, obstacle.center[0], obstacle.center[1], obstacle.center[2]);
            mask = g.voxelize(config.nx, config.ny, config.nz);
          } finally {
            g.free();
          }
          break;
        }
        default:
          break;
      }
      const s = await Solver.init(wasmCfg, mask);
      if (disposed || gen !== initGen) {
        s.free();
        return;
      }
      solver = s;
      sliceFormat = config.sliceFormat ?? "f32";
      const [nx, ny, nz] = s.dims();
      dims = { nx: nx ?? 0, ny: ny ?? 0, nz: nz ?? 0 };
      sliceInFlight = false;
      particlesInFlight = false;
      ctx.postMessage({
        type: "ready",
        reqId,
        info: {
          ...dims,
          memoryBytes: s.memoryBytes(),
          warnings: s.warnings(),
          ...(placementScale !== undefined ? { placementScale } : {}),
        },
      });
      setStatus("ready");
      if (sliceReq) await emitSlice(s, sliceReq); // початковий кадр
      if (particles.enabled) await emitParticles(s);
    });
  } catch (e) {
    fail(e, true, reqId);
  }
}

function pushOnce(): void {
  void exclusive(async () => {
    const s = solver;
    if (!s || running) return; // у русі кадри йдуть із циклу
    try {
      if (sliceReq && sliceDirty && !sliceInFlight) await emitSlice(s, sliceReq);
      if (particles.enabled && particlesDirty && !particlesInFlight) await emitParticles(s);
    } catch (e) {
      fail(e, false);
    }
  });
}

ctx.onmessage = (ev) => {
  const m = ev.data;
  switch (m.type) {
    case "loadGeometry":
      void handleLoadGeometry(m.reqId, m.bytes, m.opts);
      break;
    case "releaseGeometry":
      geometrySource = null;
      break;
    case "init":
      void handleInit(m.reqId, m.config, m.obstacle);
      break;
    case "start":
      if (solver && !running) {
        running = true;
        setStatus("running");
        void loop();
      }
      break;
    case "pause":
      if (running) {
        running = false;
        setStatus("paused");
      }
      break;
    case "reset":
      running = false;
      void exclusive(async () => {
        const s = solver;
        if (!s) return;
        try {
          s.reset();
          sliceInFlight = false;
          particlesInFlight = false;
          if (sliceReq) await emitSlice(s, sliceReq);
          if (particles.enabled) await emitParticles(s);
          emitStats(s);
          setStatus("ready");
        } catch (e) {
          fail(e, true);
        }
      });
      break;
    case "setInlet":
      void exclusive(() => {
        try {
          solver?.setInletVelocity(m.uLat);
        } catch (e) {
          fail(e, false); // напр. u поза [0, 0.2] — некритично
        }
      });
      break;
    case "setAngles":
      void exclusive(() => {
        try {
          solver?.setAngles(m.alphaDeg, m.betaDeg);
        } catch (e) {
          fail(e, false);
        }
      });
      break;
    case "setSlice":
      sliceReq = m.req;
      sliceDirty = true;
      pushOnce();
      break;
    case "setParticles":
      particles = m.opts;
      particlesDirty = true;
      pushOnce();
      break;
    case "ack":
      if (m.what === "slice") sliceInFlight = false;
      else particlesInFlight = false;
      if (!running) pushOnce(); // зріз/частинки, що змінились на паузі
      break;
    case "dispose":
      running = false;
      disposed = true;
      initGen++;
      void exclusive(() => {
        solver?.free();
        solver = null;
        geometrySource = null;
        setStatus("idle");
        self.close();
      });
      break;
  }
};
