import { describe, expect, it } from "vitest";
import { estimateMemory, formatBytes } from "./index";

describe("estimateMemory", () => {
  it("D2Q9 10x5: точні байти", () => {
    const m = estimateMemory({ nx: 10, ny: 5 });
    expect(m.cells).toBe(50);
    expect(m.distributionBytes).toBe(2 * 9 * 4 * 50); // 3600
    expect(m.maskBytes).toBe(50);
    expect(m.sliceBytes).toBe(2 * 50 * 2 * 4); // 800
    expect(m.totalBytes).toBe(3600 + 50 + 800);
  });
  it("sliceStride зменшує лише буфер зрізу (ceil)", () => {
    const m = estimateMemory({ nx: 10, ny: 5, sliceStride: 2 });
    expect(m.sliceBytes).toBe(2 * (5 * 3) * 2 * 4); // 240
    expect(m.distributionBytes).toBe(3600);
    expect(estimateMemory({ nx: 10, ny: 5, sliceStride: 0 }).sliceBytes).toBe(800);
  });
  it("D3Q19 визначається за nz > 1, або явно", () => {
    const m = estimateMemory({ nx: 4, ny: 4, nz: 4 });
    expect(m.cells).toBe(64);
    expect(m.distributionBytes).toBe(2 * 19 * 4 * 64);
    expect(estimateMemory({ nx: 4, ny: 4, nz: 1, lattice: "D3Q19" }).distributionBytes).toBe(2 * 19 * 4 * 16);
    expect(estimateMemory({ nx: 4, ny: 4, nz: 1 }).distributionBytes).toBe(2 * 9 * 4 * 16);
  });
  it("типовий кейс 600x240", () => {
    const m = estimateMemory({ nx: 600, ny: 240, sliceStride: 1 });
    expect(m.distributionBytes).toBe(144000 * 72);
    expect(m.totalBytes).toBeLessThan(20 * 1024 * 1024);
  });
  it("масштабується лінійно за кількістю комірок", () => {
    const a = estimateMemory({ nx: 100, ny: 100 }).distributionBytes;
    expect(estimateMemory({ nx: 200, ny: 100 }).distributionBytes).toBe(2 * a);
  });
});

describe("formatBytes", () => {
  it("одиниці", () => {
    expect(formatBytes(0)).toBe("0 Б");
    expect(formatBytes(1023)).toBe("1023 Б");
    expect(formatBytes(1024)).toBe("1.0 КіБ");
    expect(formatBytes(1536)).toBe("1.5 КіБ");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 МіБ");
    expect(formatBytes(2 ** 30)).toBe("1.0 ГіБ");
    expect(formatBytes(2 ** 40)).toBe("1024.0 ГіБ");
  });
});
