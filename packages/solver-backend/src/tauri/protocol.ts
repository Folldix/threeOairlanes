import type { ParticleFrame, SliceAxis, SliceField, SliceFrame } from "../types";

/** Бінарні формати нативної оболонки (див. apps/desktop/src-tauri/src/protocol.rs). Little-endian. */
export const SLICE_MAGIC = 0x434c5341; // "ASLC"
export const SLICE_VERSION = 2;
export const SLICE_HEADER_LEN = 32;
export const PARTICLE_MAGIC = 0x54525041; // "APRT"
export const PARTICLE_VERSION = 1;
export const PARTICLE_HEADER_LEN = 24;

const AXES: SliceAxis[] = ["xy", "xz", "yz"];
const FIELDS: SliceField[] = ["speed", "ux", "uy", "uz", "cp", "vorticity", "vorticityN"];

/** ASLC v2 -> кадр. `data` — view на той самий ArrayBuffer (без копіювання). */
export function parseSlice(buf: ArrayBuffer): SliceFrame {
  if (buf.byteLength < SLICE_HEADER_LEN) throw new Error("ASLC: коротший за заголовок");
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== SLICE_MAGIC) throw new Error("ASLC: невірний magic");
  const version = dv.getUint16(4, true);
  if (version !== SLICE_VERSION) throw new Error(`ASLC: непідтримувана версія ${version}`);
  const axis = AXES[dv.getUint8(6)];
  const field = FIELDS[dv.getUint8(7)];
  const dtype = dv.getUint8(8);
  if (!axis || !field || dtype > 1) throw new Error("ASLC: невідомі axis/field/dtype");
  const index = dv.getUint32(12, true);
  const width = dv.getUint32(16, true);
  const height = dv.getUint32(20, true);
  const step = Number(dv.getBigUint64(24, true));
  const n = width * height;
  const bytes = dtype === 0 ? 4 : 2;
  if (buf.byteLength < SLICE_HEADER_LEN + n * bytes) throw new Error("ASLC: обрізані дані");
  const format = dtype === 0 ? "f32" : "f16";
  const data = dtype === 0 ? new Float32Array(buf, SLICE_HEADER_LEN, n) : new Uint16Array(buf, SLICE_HEADER_LEN, n);
  return { axis, index, field, width, height, step, format, data };
}

/** APRT v1 -> кадр частинок (`[x, y, z, age]`). Без копіювання. */
export function parseParticles(buf: ArrayBuffer): ParticleFrame {
  if (buf.byteLength < PARTICLE_HEADER_LEN) throw new Error("APRT: коротший за заголовок");
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== PARTICLE_MAGIC) throw new Error("APRT: невірний magic");
  const version = dv.getUint16(4, true);
  if (version !== PARTICLE_VERSION) throw new Error(`APRT: непідтримувана версія ${version}`);
  const count = dv.getUint32(8, true);
  const stride = dv.getUint32(12, true);
  if (stride !== 4) throw new Error(`APRT: stride ${stride} != 4`);
  const step = Number(dv.getBigUint64(16, true));
  if (buf.byteLength < PARTICLE_HEADER_LEN + count * stride * 4) throw new Error("APRT: обрізані дані");
  return { count, step, data: new Float32Array(buf, PARTICLE_HEADER_LEN, count * stride) };
}
