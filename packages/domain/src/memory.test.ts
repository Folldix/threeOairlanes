import { describe, expect, it } from "vitest";
import { estimateMemory, formatBytes, maxCellsForLimits } from "./index";

describe("estimateMemory D3Q19", () => {
  it("153 Б/комірку (2*19*4 + маска) + зрізи", () => {
    const m = estimateMemory({ nx: 10, ny: 5, nz: 4 });
    expect(m.cells).toBe(200);
    expect(m.distributionBytes).toBe(2 * 19 * 4 * 200);
    expect(m.maskBytes).toBe(200);
    expect(m.distributionBytes + m.maskBytes).toBe(153 * 200);
    expect(m.sliceBytes).toBe(2 * 4 * 50); // найбільша площина xy = 10*5
    expect(m.totalBytes).toBe(153 * 200 + m.sliceBytes);
  });
  it("macroTextures +20 Б/комірку, частинки +32 Б", () => {
    const base = estimateMemory({ nx: 8, ny: 8, nz: 8 });
    expect(estimateMemory({ nx: 8, ny: 8, nz: 8, macroTextures: true }).totalBytes - base.totalBytes).toBe(20 * 512);
    expect(estimateMemory({ nx: 8, ny: 8, nz: 8, particles: 1000 }).totalBytes - base.totalBytes).toBe(32000);
  });
  it("sliceStride зменшує лише буфер зрізу (ceil)", () => {
    const m = estimateMemory({ nx: 10, ny: 5, nz: 4, sliceStride: 2 });
    expect(m.sliceBytes).toBe(2 * 4 * 5 * 3);
    expect(estimateMemory({ nx: 10, ny: 5, nz: 4, sliceStride: 0 }).sliceBytes).toBe(2 * 4 * 50);
  });
  it("реальні байти маски на хості: 2 Б/комірку (JS + WASM)", () => {
    expect(estimateMemory({ nx: 10, ny: 10, nz: 10 }).hostMaskBytes).toBe(2000);
  });
  it("лінійність за комірками", () => {
    const a = estimateMemory({ nx: 100, ny: 10, nz: 10 }).distributionBytes;
    expect(estimateMemory({ nx: 200, ny: 10, nz: 10 }).distributionBytes).toBe(2 * a);
  });
  it("ліміт комірок = min(binding, maxBuffer)/76", () => {
    expect(maxCellsForLimits(128 * 1024 * 1024, 256 * 1024 * 1024)).toBe(Math.floor((128 * 1024 * 1024) / 76));
    expect(maxCellsForLimits(2 ** 31, 2 ** 30)).toBe(Math.floor(2 ** 30 / 76));
  });
});

describe("formatBytes", () => {
  it("одиниці", () => {
    expect(formatBytes(0)).toBe("0 Б");
    expect(formatBytes(1536)).toBe("1.5 КіБ");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 МіБ");
    expect(formatBytes(2 ** 30)).toBe("1.0 ГіБ");
  });
});
