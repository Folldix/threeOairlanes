/** Перцептивно рівномірні шкали (viridis, inferno) та дивергентна синьо-біло-червона (нуль у центрі). Без jet/rainbow. */

export type ColormapName = "viridis" | "inferno" | "diverging";

/** viridis (10 опорних кольорів), t в [0,1]. */
export const VIRIDIS_STOPS = [
  "#440154", "#482878", "#3e4989", "#31688e", "#26828e", "#1f9e89", "#35b779", "#6ece58", "#b5de2b", "#fde725",
] as const;

/** inferno (10 опорних кольорів). */
export const INFERNO_STOPS = [
  "#000004", "#1b0c41", "#4a0c6b", "#781c6d", "#a52c60", "#cf4446", "#ed6925", "#fb9b06", "#f7d13d", "#fcffa4",
] as const;

/** RdBu (11 класів, ColorBrewer): синій -> білий (t = 0.5, нуль) -> червоний. */
export const DIVERGING_STOPS = [
  "#053061", "#2166ac", "#4393c3", "#92c5de", "#d1e5f0", "#f7f7f7", "#fddbc7", "#f4a582", "#d6604d", "#b2182b", "#67001f",
] as const;

export const COLORMAP_STOPS: Record<ColormapName, readonly string[]> = {
  viridis: VIRIDIS_STOPS,
  inferno: INFERNO_STOPS,
  diverging: DIVERGING_STOPS,
};

function hexToRgb(h: string): [number, number, number] {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Колір (0..255) для t в [0,1] лінійною інтерполяцією між опорними кольорами. */
export function colormapRgb(name: ColormapName, t: number): [number, number, number] {
  const stops = COLORMAP_STOPS[name].map(hexToRgb);
  const x = Math.min(Math.max(Number.isFinite(t) ? t : 0, 0), 1) * (stops.length - 1);
  const k = Math.min(stops.length - 2, Math.floor(x));
  const f = x - k;
  const a = stops[k]!;
  const b = stops[k + 1]!;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/** Таблиця size x RGBA8. */
export function buildLut(name: ColormapName, size = 256): Uint8Array {
  const out = new Uint8Array(size * 4);
  for (let i = 0; i < size; i++) {
    const [r, g, b] = colormapRgb(name, i / (size - 1));
    out[i * 4] = Math.round(r);
    out[i * 4 + 1] = Math.round(g);
    out[i * 4 + 2] = Math.round(b);
    out[i * 4 + 3] = 255;
  }
  return out;
}

export const buildViridisLut = (size = 256): Uint8Array => buildLut("viridis", size);

export function cssGradient(name: ColormapName, dir = "to right"): string {
  return `linear-gradient(${dir}, ${COLORMAP_STOPS[name].join(", ")})`;
}
export const viridisCssGradient = (dir = "to right"): string => cssGradient("viridis", dir);

export type FieldKind = "speed" | "ux" | "uy" | "uz" | "cp" | "vorticity" | "vorticityN";

export interface FieldScale {
  colormap: ColormapName;
  /** Значення, що відповідає t = 0 (для дивергентної: -max). */
  min: number;
  max: number;
  /** Множник до значення з ядра (напр. L у комірках для безрозмірної завихреності). */
  scale: number;
  label: string;
}

/**
 * Типова шкала для поля. Швидкість — viridis (0..1.5 U∞); uₓ — viridis (-0.5..1.5);
 * uy, uz, Cp, завихреність — дивергентна симетрична (нуль у центрі).
 */
export function defaultFieldScale(field: FieldKind, charLengthCells = 1): FieldScale {
  switch (field) {
    case "speed": return { colormap: "viridis", min: 0, max: 1.5, scale: 1, label: "|u| / U∞" };
    case "ux": return { colormap: "viridis", min: -0.5, max: 1.5, scale: 1, label: "uₓ / U∞" };
    case "uy": return { colormap: "diverging", min: -0.5, max: 0.5, scale: 1, label: "u_y / U∞" };
    case "uz": return { colormap: "diverging", min: -0.5, max: 0.5, scale: 1, label: "u_z / U∞" };
    case "cp": return { colormap: "diverging", min: -1, max: 1, scale: 1, label: "Cp" };
    case "vorticity": return { colormap: "diverging", min: -5, max: 5, scale: charLengthCells, label: "|ω| L / U∞" };
    // Знакова ω_n (проєкція на нормаль зрізу): симетричний діапазон, нуль (білий) у центрі.
    case "vorticityN": return { colormap: "diverging", min: -5, max: 5, scale: charLengthCells, label: "ω_n L / U∞" };
  }
}
