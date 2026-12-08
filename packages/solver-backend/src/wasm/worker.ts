/// Module worker: єдине місце, де завантажується WASM-ядро.
import wasmInit, { Solver } from "@aero-tunnel/wasm-pkg";
import { parseSolverError, type BackendStatus, type SolverConfig } from "../types";
import type { FromWorker, ToWorker } from "./protocol";

interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
}
const ctx = self as unknown as WorkerScope;

const STEPS_PER_ITER = 8;
const STATS_EVERY_MS = 100;
const SLICE_EVERY_MS = 33;
const MAX_SLICES_IN_FLIGHT = 1;

let solver: Solver | null = null;
let wasmReady: Promise<unknown> | null = null;
let running = false;
let loopActive = false;
let slicesInFlight = 0;
let status: BackendStatus = "idle";

// Серіалізація: `&mut self` методи Solver (включно з async velocitySlice) не можна викликати конкурентно.
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

function setStatus(s: BackendStatus): void {
  status = s;
  ctx.postMessage({ type: "status", status: s });
}

function fail(e: unknown, fatal: boolean, reqId?: number): void {
  running = false;
  const error = parseSolverError(e);
  ctx.postMessage(reqId === undefined ? { type: "error", error, fatal } : { type: "error", reqId, error, fatal });
  if (fatal) setStatus("error");
}

const yieldToEvents = (): Promise<void> =>
  new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });

function emitStats(s: Solver): void {
  const st = s.stats();
  if (!st) return;
  const scalars = { step: st.step, cd: st.cd, cl: st.cl, fx: st.fx, fy: st.fy, mlups: st.mlups };
  st.free();
  ctx.postMessage({ type: "scalars", scalars });
}

async function emitSlice(s: Solver): Promise<void> {
  const [w, h] = s.sliceDims();
  const arr = await s.velocitySlice();
  // Не відправляємо view на пам'ять WASM: гарантуємо власний, повний ArrayBuffer.
  const own =
    arr.byteOffset === 0 && arr.byteLength === arr.buffer.byteLength && arr.buffer instanceof ArrayBuffer
      ? arr
      : arr.slice();
  const buf = own.buffer as ArrayBuffer;
  slicesInFlight++;
  ctx.postMessage({ type: "slice", width: w ?? 0, height: h ?? 0, step: s.stepCount(), data: buf }, [buf]);
}

async function loop(): Promise<void> {
  if (loopActive) return;
  loopActive = true;
  let lastStats = 0;
  let lastSlice = 0;
  try {
    while (running && solver) {
      const s = solver;
      await exclusive(async () => {
        if (!running) return;
        s.step(STEPS_PER_ITER);
        const now = performance.now();
        if (now - lastSlice >= SLICE_EVERY_MS && slicesInFlight < MAX_SLICES_IN_FLIGHT) {
          lastSlice = now;
          await emitSlice(s); // await readback також синхронізує чергу GPU (backpressure)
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

async function handleInit(reqId: number, config: SolverConfig, mask: Uint8Array | null): Promise<void> {
  running = false;
  setStatus("initializing");
  try {
    if (!("gpu" in navigator)) {
      throw new Error("[AdapterUnavailable] WebGPU недоступний у цьому браузері/воркері (navigator.gpu відсутній).");
    }
    wasmReady ??= wasmInit();
    await wasmReady;
    await exclusive(() => {
      solver?.free();
      solver = null;
    });
    const s = await Solver.init(config, mask);
    solver = s;
    const [nx, ny, nz] = s.dims();
    const [sw, sh] = s.sliceDims();
    ctx.postMessage({
      type: "ready",
      reqId,
      info: { nx: nx ?? 0, ny: ny ?? 0, nz: nz ?? 1, sliceWidth: sw ?? 0, sliceHeight: sh ?? 0 },
    });
    setStatus("ready");
    await exclusive(() => emitSlice(s)); // початковий кадр
  } catch (e) {
    fail(e, true, reqId);
  }
}

ctx.onmessage = (ev) => {
  const m = ev.data;
  switch (m.type) {
    case "init":
      void handleInit(m.reqId, m.config, m.obstacleMask);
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
      void exclusive(async () => {
        if (!solver) return;
        try {
          solver.reset();
          await emitSlice(solver);
          emitStats(solver);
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
    case "sliceAck":
      slicesInFlight = Math.max(0, slicesInFlight - 1);
      break;
    case "dispose":
      running = false;
      void exclusive(() => {
        solver?.free();
        solver = null;
        setStatus("idle");
        self.close();
      });
      break;
  }
};

void status;
