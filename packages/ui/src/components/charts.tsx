import { useMemo } from "react";
import { DEFAULT_CONVERGENCE_TOLERANCE, DEFAULT_CONVERGENCE_WINDOW, convergenceStatus } from "@aero-tunnel/domain";
import type { ForceSample } from "../store";
import { cx } from "./primitives";

export interface ChartSeries {
  name: string;
  color: string;
  points: ReadonlyArray<readonly [number, number]>;
}

const W = 600;
const H = 180;
const PAD = { l: 46, r: 10, t: 8, b: 20 };
const MAX_POINTS = 500;

const decimate = (p: ChartSeries["points"]): ChartSeries["points"] => {
  if (p.length <= MAX_POINTS) return p;
  const k = Math.ceil(p.length / MAX_POINTS);
  return p.filter((_, i) => i % k === 0 || i === p.length - 1);
};

function fmtTick(v: number, log: boolean): string {
  if (log) return `1e${Math.round(v)}`;
  const a = Math.abs(v);
  return a !== 0 && (a < 0.01 || a >= 1000) ? v.toExponential(1) : v.toFixed(a < 10 ? 2 : 0);
}

/** Простий SVG-графік кількох серій (опціонально логарифмічна вісь Y — для залишків). */
export function LineChart({ series, logY = false, xLabel = "крок", testId, empty = "Немає даних" }: {
  series: ChartSeries[];
  logY?: boolean;
  xLabel?: string;
  testId?: string;
  empty?: string;
}) {
  const prepared = useMemo(() => {
    const ss = series.map((s) => ({
      ...s,
      points: decimate(s.points).filter(([, y]) => Number.isFinite(y) && (!logY || y > 0)).map(([x, y]) => [x, logY ? Math.log10(y) : y] as const),
    }));
    const all = ss.flatMap((s) => s.points);
    if (all.length === 0) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of all) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    if (x1 === x0) x1 = x0 + 1;
    const padY = y1 === y0 ? 0.5 : (y1 - y0) * 0.1;
    return { ss, x0, x1, y0: y0 - padY, y1: y1 + padY };
  }, [series, logY]);

  return (
    <svg data-testid={testId} viewBox={`0 0 ${W} ${H}`} className="h-44 w-full rounded border border-line bg-panel" role="img" aria-label="Графік">
      {!prepared ? (
        <text x={W / 2} y={H / 2} textAnchor="middle" className="fill-muted text-[12px]">{empty}</text>
      ) : (
        <>
          {[0, 1, 2, 3].map((i) => {
            const v = prepared.y0 + ((prepared.y1 - prepared.y0) * i) / 3;
            const y = H - PAD.b - ((v - prepared.y0) / (prepared.y1 - prepared.y0)) * (H - PAD.t - PAD.b);
            return (
              <g key={i}>
                <line x1={PAD.l} x2={W - PAD.r} y1={y} y2={y} className="stroke-line" strokeWidth={0.5} />
                <text x={PAD.l - 4} y={y + 3} textAnchor="end" className="fill-muted text-[10px]" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {fmtTick(v, logY)}
                </text>
              </g>
            );
          })}
          <text x={W - PAD.r} y={H - 4} textAnchor="end" className="fill-muted text-[10px]" style={{ fontVariantNumeric: "tabular-nums" }}>
            {xLabel}: {prepared.x1.toFixed(0)}
          </text>
          {prepared.ss.map((s) => (
            <polyline
              key={s.name}
              fill="none"
              stroke={s.color}
              strokeWidth={1.5}
              points={s.points
                .map(([x, y]) => {
                  const px = PAD.l + ((x - prepared.x0) / (prepared.x1 - prepared.x0)) * (W - PAD.l - PAD.r);
                  const py = H - PAD.b - ((y - prepared.y0) / (prepared.y1 - prepared.y0)) * (H - PAD.t - PAD.b);
                  return `${px.toFixed(1)},${py.toFixed(1)}`;
                })
                .join(" ")}
            />
          ))}
        </>
      )}
    </svg>
  );
}

export const CD_COLOR = "#10b981";
export const CL_COLOR = "#60a5fa";

/** Графік Cd/Cl за кроками з індикатором збіжності (коливання < 1 % за вікно). */
export function ForceChart({ history, testId = "force-chart", className }: { history: readonly ForceSample[]; testId?: string; className?: string }) {
  const series = useMemo<ChartSeries[]>(
    () => [
      { name: "Cd", color: CD_COLOR, points: history.map((s) => [s.step, s.cd] as const) },
      { name: "Cl", color: CL_COLOR, points: history.map((s) => [s.step, s.cl] as const) },
    ],
    [history],
  );
  const conv = useMemo(() => convergenceStatus(history), [history]);
  const have = conv.cdVariation !== null;
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <LineChart series={series} testId={testId} empty="Запустіть розрахунок — тут з'явиться Cd(крок) і Cl(крок)" />
      <div className="flex items-center justify-between text-xs">
        <span className="flex gap-3">
          <span style={{ color: CD_COLOR }}>● Cd</span>
          <span style={{ color: CL_COLOR }}>● Cl</span>
        </span>
        <span
          data-testid="convergence-indicator"
          data-converged={conv.converged ? "true" : "false"}
          className={cx("tabular rounded-full border px-2 py-0.5", conv.converged ? "border-emerald-500/60 text-emerald-400" : "border-line text-muted")}
          title={`Збіжність: коливання Cd і Cl за останні ${DEFAULT_CONVERGENCE_WINDOW} відліків < ${DEFAULT_CONVERGENCE_TOLERANCE * 100} %`}
        >
          {!have
            ? `збіжність: накопичення (${conv.samples}/${DEFAULT_CONVERGENCE_WINDOW})`
            : conv.converged
              ? `збіглось · Δ ${(Math.max(conv.cdVariation ?? 0, conv.clVariation ?? 0) * 100).toFixed(2)} %`
              : `не збіглось · Δ ${(Math.max(conv.cdVariation ?? 0, conv.clVariation ?? 0) * 100).toFixed(1)} %`}
        </span>
      </div>
    </div>
  );
}
