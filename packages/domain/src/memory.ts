export type Lattice = "D2Q9" | "D3Q19";

const Q: Record<Lattice, number> = { D2Q9: 9, D3Q19: 19 };

export interface MemoryEstimate {
  cells: number;
  /** 2 буфери ping-pong x Q x 4 байти (f32). */
  distributionBytes: number;
  /** Маска перешкод, 1 байт/комірка. */
  maskBytes: number;
  /** Буфер зрізу (ux,uy) f32 + staging-копія. */
  sliceBytes: number;
  totalBytes: number;
}

export function estimateMemory(args: {
  lattice?: Lattice;
  nx: number;
  ny: number;
  nz?: number;
  sliceStride?: number;
}): MemoryEstimate {
  const lattice = args.lattice ?? ((args.nz ?? 1) > 1 ? "D3Q19" : "D2Q9");
  const cells = args.nx * args.ny * (args.nz ?? 1);
  const distributionBytes = 2 * Q[lattice] * 4 * cells;
  const maskBytes = cells;
  const stride = Math.max(1, args.sliceStride ?? 1);
  const sliceCells = Math.ceil(args.nx / stride) * Math.ceil(args.ny / stride);
  const sliceBytes = 2 * (sliceCells * 2 * 4);
  return {
    cells,
    distributionBytes,
    maskBytes,
    sliceBytes,
    totalBytes: distributionBytes + maskBytes + sliceBytes,
  };
}

export function formatBytes(n: number): string {
  const u = ["Б", "КіБ", "МіБ", "ГіБ"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}
