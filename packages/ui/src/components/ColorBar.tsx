import { cssGradient, defaultFieldScale, type FieldKind } from "@aero-tunnel/render";

/** Шкала поля: viridis для швидкості, дивергентна синьо-біло-червона для Cp/завихреності. */
export function ColorBar({ field, charLengthCells = 1, className }: { field: FieldKind; charLengthCells?: number; className?: string }) {
  const s = defaultFieldScale(field, charLengthCells);
  const mid = (s.min + s.max) / 2;
  return (
    <div data-testid="colorbar" data-colormap={s.colormap} className={className ?? "pres-text pres-legend pointer-events-none absolute bottom-3 left-3 w-56 text-xs text-fg"}>
      <div className="mb-1 opacity-90">{s.label}</div>
      <div className="h-2.5 rounded" style={{ background: cssGradient(s.colormap) }} />
      <div className="mt-0.5 flex justify-between font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
        <span>{s.min}</span>
        <span>{Number.isInteger(mid) ? mid : mid.toFixed(2)}</span>
        <span>{s.max}</span>
      </div>
    </div>
  );
}
