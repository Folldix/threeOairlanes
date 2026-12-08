/** viridis (10 опорних кольорів, перцептивно рівномірна), t в [0,1]. */
export const VIRIDIS_STOPS = [
  "#440154", "#482878", "#3e4989", "#31688e", "#26828e", "#1f9e89", "#35b779", "#6ece58", "#b5de2b", "#fde725",
] as const;

function hexToRgb(h: string): [number, number, number] {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Таблиця size x RGBA8 (лінійна інтерполяція між опорними кольорами). */
export function buildViridisLut(size = 256): Uint8Array {
  const out = new Uint8Array(size * 4);
  const stops = VIRIDIS_STOPS.map(hexToRgb);
  for (let i = 0; i < size; i++) {
    const t = (i / (size - 1)) * (stops.length - 1);
    const k = Math.min(stops.length - 2, Math.floor(t));
    const f = t - k;
    const a = stops[k]!;
    const b = stops[k + 1]!;
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(a[c]! + (b[c]! - a[c]!) * f);
    out[i * 4 + 3] = 255;
  }
  return out;
}

export function viridisCssGradient(dir = "to right"): string {
  return `linear-gradient(${dir}, ${VIRIDIS_STOPS.join(", ")})`;
}
