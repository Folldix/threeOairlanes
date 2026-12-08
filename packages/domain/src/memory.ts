/** Байт на комірку D3Q19: 2 буфери популяцій (2*19*4 = 152) + маска (1). */
export const BYTES_PER_CELL_CORE = 153;
/** Додатково, якщо ввімкнено 3D-текстури макрополів. */
export const BYTES_PER_CELL_MACRO = 20;
/** Байт на трасер (позиція vec4 + службовий буфер). */
export const BYTES_PER_PARTICLE = 32;
/** Один буфер популяцій: 19 * 4 байт на комірку (обмежений maxStorageBufferBindingSize/maxBufferSize). */
export const BYTES_PER_CELL_BINDING = 76;

export interface MemoryEstimate {
  cells: number;
  /** 2 буфери ping-pong x 19 x 4 байти (f32). */
  distributionBytes: number;
  /** Маска перешкод на GPU, 1 байт/комірку. */
  maskBytes: number;
  macroBytes: number;
  particleBytes: number;
  /** Буфер зрізу + staging (f32, найбільша площина). */
  sliceBytes: number;
  /** Загалом на GPU. */
  totalBytes: number;
  /**
   * Пам'ять хоста під час ініціалізації (реальні байти маски): копія у WASM/Rust (Vec) і
   * копія у JS (Uint8Array, Transferable) -> 2 байти/комірку; не входить у `totalBytes`.
   */
  hostMaskBytes: number;
}

export interface MemoryArgs {
  nx: number;
  ny: number;
  nz: number;
  sliceStride?: number;
  macroTextures?: boolean;
  particles?: number;
}

export function estimateMemory(a: MemoryArgs): MemoryEstimate {
  const cells = a.nx * a.ny * a.nz;
  const stride = Math.max(1, a.sliceStride ?? 1);
  const px = (w: number, h: number) => Math.ceil(w / stride) * Math.ceil(h / stride);
  const maxSlicePx = Math.max(px(a.nx, a.ny), px(a.nx, a.nz), px(a.ny, a.nz));
  const distributionBytes = 2 * 19 * 4 * cells;
  const maskBytes = cells;
  const macroBytes = a.macroTextures ? BYTES_PER_CELL_MACRO * cells : 0;
  const particleBytes = BYTES_PER_PARTICLE * (a.particles ?? 0);
  const sliceBytes = 2 * 4 * maxSlicePx;
  return {
    cells,
    distributionBytes,
    maskBytes,
    macroBytes,
    particleBytes,
    sliceBytes,
    totalBytes: distributionBytes + maskBytes + macroBytes + particleBytes + sliceBytes,
    hostMaskBytes: 2 * cells,
  };
}

/** Максимум комірок для пристрою: min(maxStorageBufferBindingSize, maxBufferSize) / 76. */
export function maxCellsForLimits(maxStorageBufferBindingSize: number, maxBufferSize: number): number {
  return Math.floor(Math.min(maxStorageBufferBindingSize, maxBufferSize) / BYTES_PER_CELL_BINDING);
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
