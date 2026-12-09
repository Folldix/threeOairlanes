import { buildDesktopDeepLink, isTrtRisk, reMismatchRatio, RE_CELL_TRT_LIMIT, RE_MISMATCH_TOL } from "@aero-tunnel/domain";
import { useShallow } from "zustand/react/shallow";
import { liveMetrics, useSimStore } from "../store";
import { cx } from "./primitives";

/**
 * Попередження про ризик нестабільності TRT (Re_cell > 7) або суттєву розбіжність ефективного Re з заданим.
 * Джерела: `trtRisk`/`reCell` з потоку скалярів ядра, `warnings()` при init і передбачення за планом (живе U).
 * Порада: збільшити сітку або відкрити кейс у десктопі (deep link `aerotunnel://open?case=`).
 */
export function TrtWarning({ className }: { className?: string }) {
  const live = useSimStore(useShallow((s) => liveMetrics(s)));
  const scalars = useSimStore((s) => s.scalars);
  const warnings = useSimStore((s) => s.warnings);
  const caseDef = useSimStore((s) => s.caseDef);
  const kind = useSimStore((s) => s.backendKind);
  const running = useSimStore((s) => s.status === "running" || s.status === "paused");
  // живі скаляри ядра точніші за прогноз, але запізнюються після зміни U -> беремо максимум
  const reCell = Math.max(live.reCell, running && scalars ? scalars.reCell : 0);
  // Попередження з init() застаріває при зміні U: враховуємо його лише поки немає живих скалярів ядра
  // і прогноз за поточним планом не показує явно безпечного Re_cell.
  const liveKnown = running && !!scalars;
  const initRisk = !liveKnown && live.reCell >= 0.9 * RE_CELL_TRT_LIMIT && warnings.some((w) => /Re_cell|TRT/i.test(w));
  const risk = isTrtRisk(reCell) || (running && !!scalars?.trtRisk) || initRisk;
  const mismatch = reMismatchRatio(live.re, live.reEffective) > RE_MISMATCH_TOL;
  if (!risk && !mismatch) return null;
  return (
    <div
      role="status"
      data-testid="trt-warning"
      data-re-cell={reCell.toFixed(2)}
      data-risk={risk ? "true" : "false"}
      className={cx("pres-text flex max-w-sm flex-col gap-1 rounded-lg border border-amber-500/70 bg-panel/95 p-2 text-xs text-warn backdrop-blur", className)}
    >
      {risk && (
        <span>
          Ризик нестабільності TRT: Re<sub>cell</sub> = <span className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>{reCell.toFixed(1)}</span>
          {isTrtRisk(reCell) ? ` > ${RE_CELL_TRT_LIMIT}` : `; у частині комірок локальне |u|/ν > ${RE_CELL_TRT_LIMIT}`}. Збільште сітку або зменште швидкість.
        </span>
      )}
      {mismatch && !risk && (
        <span>
          Ефективне Re ({live.reEffective.toFixed(0)}) суттєво відрізняється від заданого ({live.re.toFixed(0)}). Збільште сітку.
        </span>
      )}
      {kind === "wasm" && (
        <a data-testid="trt-desktop-link" href={buildDesktopDeepLink(caseDef)} className="font-medium underline">
          Відкрити кейс у десктопі
        </a>
      )}
    </div>
  );
}
