export interface ForceSampleLike {
  step: number;
  cd: number;
  cl: number;
}

export interface ConvergenceOptions {
  /** Кількість останніх відліків у вікні. */
  window?: number;
  /** Допустиме відносне коливання (частка), типово 0.01 = 1 %. */
  tolerance?: number;
  /** Нижня межа масштабу, щоб не ділити на ~0. */
  scaleFloor?: number;
}

export interface ConvergenceStatus {
  converged: boolean;
  /** Відліків у вікні. */
  samples: number;
  /** (max-min)/масштаб для Cd. */
  cdVariation: number | null;
  /** (max-min)/масштаб для Cl; масштаб — |<Cd>| (Cl коливається біля 0). */
  clVariation: number | null;
  meanCd: number | null;
}

export const DEFAULT_CONVERGENCE_WINDOW = 20;
export const DEFAULT_CONVERGENCE_TOLERANCE = 0.01;

/** Чиста функція: коливання Cd і Cl за останнє вікно відліків < tolerance (1 %). */
export function convergenceStatus(history: readonly ForceSampleLike[], opts: ConvergenceOptions = {}): ConvergenceStatus {
  const window = opts.window ?? DEFAULT_CONVERGENCE_WINDOW;
  const tol = opts.tolerance ?? DEFAULT_CONVERGENCE_TOLERANCE;
  const floor = opts.scaleFloor ?? 1e-3;
  const tail = history.slice(-window).filter((s) => Number.isFinite(s.cd) && Number.isFinite(s.cl));
  if (tail.length < window) {
    return { converged: false, samples: tail.length, cdVariation: null, clVariation: null, meanCd: null };
  }
  const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
  const meanCd = tail.reduce((s, x) => s + x.cd, 0) / tail.length;
  const scale = Math.max(Math.abs(meanCd), floor);
  const cdVariation = spread(tail.map((x) => x.cd)) / scale;
  const clVariation = spread(tail.map((x) => x.cl)) / scale;
  return { converged: cdVariation < tol && clVariation < tol, samples: tail.length, cdVariation, clVariation, meanCd };
}
