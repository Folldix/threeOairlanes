import * as Slider from "@radix-ui/react-slider";
import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";

export const cx = (...a: (string | false | null | undefined)[]): string => a.filter(Boolean).join(" ");
const TABULAR = { fontVariantNumeric: "tabular-nums" } as const;

export function Button({
  variant = "secondary",
  className,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger" }) {
  return (
    <button
      type="button"
      {...p}
      className={cx(
        "rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-hover disabled:cursor-not-allowed disabled:opacity-40",
        variant === "primary" && "bg-accent text-white hover:bg-accent-hover",
        variant === "secondary" && "bg-raise text-fg hover:brightness-110 border border-line",
        variant === "ghost" && "text-fg hover:bg-raise",
        variant === "danger" && "bg-red-700 text-white hover:bg-red-600",
        className,
      )}
    />
  );
}

export function Panel({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <section data-testid={testId} className="rounded-lg border border-line bg-panel p-3">
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">{title}</h2>
      <div className="flex flex-col gap-2">{children}</div>
    </section>
  );
}

/** Числовий показник реального часу (tabular-nums). */
export function Stat({ label, value, unit, testId }: { label: string; value: string; unit?: string; testId?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-xs text-muted">{label}</span>
      <span className="font-mono text-sm text-fg" style={TABULAR}>
        <span data-testid={testId}>{value}</span>
        {unit ? <span className="ml-1 text-xs text-muted">{unit}</span> : null}
      </span>
    </div>
  );
}

/**
 * Числове поле з чернеткою: поки користувач друкує, текст поля не перезаписується значенням зі store,
 * а `onChange` викликається лише для коректних чисел у межах `[min, max]`. Без цього проміжні значення
 * («0», «0.0» під час набору «0.03») відкидалися перевіркою й поле поверталося до старого числа
 * (набране «0.03» перетворювалося на «0.0503»). Enter/втрата фокусу показують фактичне значення.
 */
export function NumberField({
  label, value, onChange, unit, step, min, max, integer, testId, disabled,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  unit?: string;
  step?: number;
  min?: number;
  max?: number;
  integer?: boolean;
  testId?: string;
  disabled?: boolean;
}) {
  const shown = Number.isFinite(value) ? String(value) : "";
  const [draft, setDraft] = useState<string | null>(null);
  const accept = (v: number): boolean => Number.isFinite(v) && (min === undefined || v >= min) && (max === undefined || v <= max);
  return (
    <label className="flex items-center justify-between gap-2 text-xs text-muted">
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <input
          data-testid={testId}
          type="number"
          inputMode={integer ? "numeric" : "decimal"}
          disabled={disabled}
          value={draft ?? shown}
          step={step ?? (integer ? 1 : "any")}
          min={min}
          max={max}
          aria-invalid={draft !== null && !accept(Number(draft)) ? true : undefined}
          onChange={(e) => {
            setDraft(e.target.value);
            const raw = e.target.valueAsNumber;
            const v = integer ? Math.round(raw) : raw;
            if (accept(v) && v !== value) onChange(v);
          }}
          onBlur={() => setDraft(null)}
          onKeyDown={(e) => {
            if (e.key === "Enter") setDraft(null);
            else if (e.key === "Escape") {
              setDraft(null);
              e.currentTarget.blur();
            }
          }}
          className="w-24 rounded border border-line bg-raise px-2 py-1 text-right font-mono text-sm text-fg disabled:opacity-50 aria-[invalid=true]:border-red-600"
          style={TABULAR}
        />
        {unit ? <span className="w-8 text-muted">{unit}</span> : null}
      </span>
    </label>
  );
}

export function LabeledSlider({
  label, value, min, max, step, onChange, display, testId, disabled,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  display: string;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex justify-between text-xs text-muted">
        <span>{label}</span>
        <span className="font-mono text-fg" style={TABULAR} data-testid={testId ? `${testId}-value` : undefined}>
          {display}
        </span>
      </div>
      <Slider.Root
        data-testid={testId}
        disabled={disabled}
        className="relative flex h-5 w-full touch-none select-none items-center"
        value={[Math.min(Math.max(value, min), max)]}
        min={min}
        max={max}
        step={step}
        onValueChange={(v) => v[0] !== undefined && onChange(v[0])}
      >
        <Slider.Track className="relative h-1 grow rounded bg-line">
          <Slider.Range className="absolute h-full rounded bg-accent-hover" />
        </Slider.Track>
        <Slider.Thumb aria-label={label} className="block h-4 w-4 rounded-full bg-fg shadow focus:outline-none focus:ring-2 focus:ring-accent-hover" />
      </Slider.Root>
    </div>
  );
}

export function Segmented<T extends string>({
  value, options, onChange, testId, label,
}: {
  value: T;
  options: { value: T; label: string; disabled?: boolean; title?: string }[];
  onChange: (v: T) => void;
  testId?: string;
  label?: string;
}) {
  return (
    <div role="group" aria-label={label} data-testid={testId} className="inline-flex overflow-hidden rounded-md border border-line">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          disabled={o.disabled}
          title={o.title}
          data-testid={testId ? `${testId}-${o.value}` : undefined}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cx(
            "px-2.5 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40",
            o.value === value ? "bg-accent text-white" : "bg-raise text-fg hover:brightness-110",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Alert({ kind, children, testId }: { kind: "error" | "warning" | "info"; children: ReactNode; testId?: string }) {
  const c =
    kind === "error"
      ? "border-red-600/70 bg-red-500/10 text-danger"
      : kind === "warning"
        ? "border-amber-500/70 bg-amber-500/10 text-warn"
        : "border-sky-500/60 bg-sky-500/10 text-info";
  return (
    <div role={kind === "error" ? "alert" : "status"} data-testid={testId} className={cx("rounded border p-2 text-sm", c)}>
      {children}
    </div>
  );
}
