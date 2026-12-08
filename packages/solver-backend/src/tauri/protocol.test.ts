import { describe, expect, it } from "vitest";
import { parseParticles, parseSlice } from "./protocol";

function sliceBuf(dtype: 0 | 1, axis: number, field: number): ArrayBuffer {
  const n = 3 * 2;
  const bytes = dtype === 0 ? 4 : 2;
  const buf = new ArrayBuffer(32 + n * bytes);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x434c5341, true);
  dv.setUint16(4, 2, true);
  dv.setUint8(6, axis);
  dv.setUint8(7, field);
  dv.setUint8(8, dtype);
  dv.setUint32(12, 9, true);
  dv.setUint32(16, 3, true);
  dv.setUint32(20, 2, true);
  dv.setBigUint64(24, 77n, true);
  if (dtype === 0) for (let i = 0; i < n; i++) dv.setFloat32(32 + 4 * i, i + 0.5, true);
  else for (let i = 0; i < n; i++) dv.setUint16(32 + 2 * i, 0x3c00, true);
  return buf;
}

describe("ASLC v2", () => {
  it("розбирає f32 без копіювання", () => {
    const buf = sliceBuf(0, 1, 4);
    const f = parseSlice(buf);
    expect(f).toMatchObject({ axis: "xz", field: "cp", index: 9, width: 3, height: 2, step: 77, format: "f32" });
    expect((f.data as Float32Array)[5]).toBe(5.5);
    expect(f.data.buffer).toBe(buf);
  });
  it("розбирає f16", () => {
    const f = parseSlice(sliceBuf(1, 2, 5));
    expect(f).toMatchObject({ axis: "yz", field: "vorticity", format: "f16" });
    expect(f.data).toBeInstanceOf(Uint16Array);
  });
  it("код 6 = знакова завихреність vorticityN", () => {
    expect(parseSlice(sliceBuf(0, 0, 6)).field).toBe("vorticityN");
    expect(() => parseSlice(sliceBuf(0, 0, 7))).toThrow();
  });
  it("відхиляє зіпсоване", () => {
    expect(() => parseSlice(new ArrayBuffer(8))).toThrow();
    const b = sliceBuf(0, 0, 0);
    new DataView(b).setUint16(4, 1, true);
    expect(() => parseSlice(b)).toThrow(/версія/);
    expect(() => parseSlice(b.slice(0, 40))).toThrow();
  });
});

describe("APRT v1", () => {
  it("розбирає частинки", () => {
    const buf = new ArrayBuffer(24 + 32);
    const dv = new DataView(buf);
    dv.setUint32(0, 0x54525041, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, 2, true);
    dv.setUint32(12, 4, true);
    dv.setBigUint64(16, 5n, true);
    dv.setFloat32(24, 1.5, true);
    const p = parseParticles(buf);
    expect(p.count).toBe(2);
    expect(p.step).toBe(5);
    expect(p.data.length).toBe(8);
    expect(p.data[0]).toBe(1.5);
  });
});
