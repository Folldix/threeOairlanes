import type { SliceFrame } from "@aero-tunnel/solver-backend";
import { sliceToFloat32 } from "@aero-tunnel/solver-backend";
import type { ForceSample } from "./store";

export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** CSV історії сил: step,cd,cl,cs. */
export function forceHistoryCsv(h: readonly ForceSample[]): string {
  return ["step,cd,cl,cs", ...h.map((s) => `${s.step},${s.cd},${s.cl},${s.cs}`)].join("\n") + "\n";
}

/**
 * VTK (legacy ASCII, STRUCTURED_POINTS) двовимірного зрізу. Повне 3D-поле з GPU не вивантажується
 * (інваріант продуктивності) — експортується лише поточний зріз; повний VTK дає сервер (`vtk_url`).
 */
export function sliceVtk(frame: SliceFrame, dx = 1): string {
  const data = sliceToFloat32(frame);
  const rows: string[] = [];
  for (let i = 0; i < data.length; i++) rows.push(Number.isFinite(data[i]!) ? String(data[i]) : "0");
  return [
    "# vtk DataFile Version 3.0",
    `AeroTunnel slice ${frame.axis} index=${frame.index} field=${frame.field} step=${frame.step}`,
    "ASCII",
    "DATASET STRUCTURED_POINTS",
    `DIMENSIONS ${frame.width} ${frame.height} 1`,
    "ORIGIN 0 0 0",
    `SPACING ${dx} ${dx} 1`,
    `POINT_DATA ${data.length}`,
    `SCALARS ${frame.field} float 1`,
    "LOOKUP_TABLE default",
    rows.join("\n"),
    "",
  ].join("\n");
}
