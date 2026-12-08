import * as Slider from "@radix-ui/react-slider";
import type { ButtonHTMLAttributes, ReactNode } from "react";

const cx = (...a: (string | false | undefined)[]): string => a.filter(Boolean).join(" ");

export function Button({
  variant = "secondary",
  className,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" }) {
  return (
    <button
      {...p}
      className={cx(
        "rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
        variant === "primary"
          ? "bg-emerald-600 text-white hover:bg-emerald-500"
          : "bg-zinc-700 text-zinc-100 hover:bg-zinc-600",
        className,
      )}
    />
  );
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-700/60 bg-zinc-900/60 p-3">
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">{title}</h2>
      <div className="flex flex-col gap-2">{children}</div>
    </section>
  );
}

/** Числовий показник реального часу (tabular-nums). */
export function Stat({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-xs text-zinc-400">{label}</span>
      <span className="font-mono text-sm text-zinc-100" style={{ fontVariantNumeric: "tabular-nums" }}>
        {value}
        {unit ? <span className="ml-1 text-xs text-zinc-500">{unit}</span> : null}
      </span>
    </div>
  );
}

export function NumberField({
  label,
  value,
  onChange,
  unit,
  step,
  min,
  integer,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  unit?: string;
  step?: number;
  min?: number;
  integer?: boolean;
}) {
  return (
    <label className="flex items-center justify-between gap-2 text-xs text-zinc-400">
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="number"
          value={Number.isFinite(value) ? value : ""}
          step={step ?? (integer ? 1 : "any")}
          min={min}
          onChange={(e) => {
            const v = e.target.valueAsNumber;
            if (Number.isFinite(v)) onChange(integer ? Math.round(v) : v);
          }}
          className="w-24 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-right font-mono text-sm text-zinc-100"
          style={{ fontVariantNumeric: "tabular-nums" }}
        />
        {unit ? <span className="w-6 text-zinc-500">{unit}</span> : null}
      </span>
    </label>
  );
}

export function LabeledSlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  display,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  display: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex justify-between text-xs text-zinc-400">
        <span>{label}</span>
        <span className="font-mono text-zinc-100" style={{ fontVariantNumeric: "tabular-nums" }}>
          {display}
        </span>
      </div>
      <Slider.Root
        className="relative flex h-5 w-full touch-none select-none items-center"
        value={[Math.min(Math.max(value, min), max)]}
        min={min}
        max={max}
        step={step}
        onValueChange={(v) => v[0] !== undefined && onChange(v[0])}
      >
        <Slider.Track className="relative h-1 grow rounded bg-zinc-700">
          <Slider.Range className="absolute h-full rounded bg-emerald-500" />
        </Slider.Track>
        <Slider.Thumb aria-label={label} className="block h-4 w-4 rounded-full bg-zinc-100 shadow focus:outline-none focus:ring-2 focus:ring-emerald-400" />
      </Slider.Root>
    </div>
  );
}
