import { cx } from "./primitives";

export type AccuracyKind = "wasm" | "tauri" | "server";

const INFO: Record<AccuracyKind, { label: string; hint: string; tone: string }> = {
  wasm: {
    label: "Браузер WebGPU",
    hint: "LBM D3Q19 на GPU у браузері: швидка оцінка, обмежена сітка (f32). Для еталонних чисел — десктоп або сервер OpenFOAM.",
    tone: "border-sky-500/60 text-sky-400",
  },
  tauri: {
    label: "Десктоп нативно",
    hint: "LBM D3Q19 нативно (wgpu): більші сітки і вища швидкість, ніж у браузері.",
    tone: "border-emerald-500/60 text-emerald-400",
  },
  server: {
    label: "Сервер OpenFOAM",
    hint: "Еталонний розрахунок: snappyHexMesh + simpleFoam (RANS). Найвища точність, довший час.",
    tone: "border-violet-500/60 text-violet-400",
  },
};

export const accuracyLabel = (k: AccuracyKind): string => INFO[k].label;

/** Бейдж точності/походження результату. */
export function AccuracyBadge({ kind, className }: { kind: AccuracyKind; className?: string }) {
  const i = INFO[kind];
  return (
    <span
      data-testid="accuracy-badge"
      data-kind={kind}
      title={i.hint}
      className={cx("inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium", i.tone, className)}
    >
      {i.label}
    </span>
  );
}
