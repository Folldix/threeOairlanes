import type { CaseCreate, SolverSpec } from "@aero-tunnel/api-client/types";
import { AIR_NU, AIR_RHO, DEFAULT_SOLVER } from "./case";

/**
 * Структурна перевірка `Case` із зовнішнього джерела (deep link `aerotunnel://`, файл `.aero`).
 * Такі дані може сформувати будь-хто, тож перед передачею в store їх треба перевірити: інакше
 * некоректний об'єкт (напр. без `domain`) ламає перерахунок плану. Повертає НОВИЙ об'єкт лише з
 * відомими полями контракту (зайві ключі відкидаються, необов'язкові поля потоку отримують типові
 * значення) або `null`, якщо обов'язкових полів немає чи вони не того типу.
 *
 * Фізичну валідацію (діапазони, кубічність комірок тощо) далі робить `validateCase`.
 */
export function parseCaseCreate(raw: unknown): CaseCreate | null {
  if (!isObj(raw)) return null;
  const { name, geometry: g, domain: d, flow: f, reference: r, solver: s } = raw;
  if (typeof name !== "string" || !isObj(g) || !isObj(d) || !isObj(f) || !isObj(r)) return null;

  let geometry: CaseCreate["geometry"];
  if (g["kind"] === "sphere" || g["kind"] === "cylinder") {
    if (!isNum(g["diameter"])) return null;
    const center = vec3OrNull(g["center"]);
    if (center === undefined) return null;
    if (g["kind"] === "sphere") {
      geometry = { kind: "sphere", diameter: g["diameter"], center };
    } else {
      const length = g["length"];
      if (length !== undefined && length !== null && !isNum(length)) return null;
      geometry = { kind: "cylinder", diameter: g["diameter"], length: length ?? null, center };
    }
  } else if (g["kind"] === "mesh") {
    if (typeof g["geometry_id"] !== "string") return null;
    const scale = g["scale"] ?? 1;
    if (!isNum(scale)) return null;
    geometry = { kind: "mesh", geometry_id: g["geometry_id"], scale };
  } else {
    return null;
  }

  for (const k of ["size_x", "size_y", "size_z", "nx", "ny", "nz"] as const) if (!isNum(d[k])) return null;
  const mode = d["mode"] ?? "3d";
  if (mode !== "2d" && mode !== "3d") return null;
  const domain: CaseCreate["domain"] = {
    mode,
    size_x: d["size_x"] as number,
    size_y: d["size_y"] as number,
    size_z: d["size_z"] as number,
    nx: d["nx"] as number,
    ny: d["ny"] as number,
    nz: d["nz"] as number,
  };

  const flowNum = (k: string, def: number): number | null => {
    const v = f[k] ?? def;
    return isNum(v) ? v : null;
  };
  const inlet = f["inlet_velocity"];
  const nu = flowNum("kinematic_viscosity", AIR_NU);
  const rho = flowNum("density", AIR_RHO);
  const alpha = flowNum("angle_of_attack_deg", 0);
  const beta = flowNum("sideslip_deg", 0);
  const ti = flowNum("turbulence_intensity", 0.01);
  if (!isNum(inlet) || nu === null || rho === null || alpha === null || beta === null || ti === null) return null;
  const flow: CaseCreate["flow"] = {
    inlet_velocity: inlet,
    kinematic_viscosity: nu,
    density: rho,
    angle_of_attack_deg: alpha,
    sideslip_deg: beta,
    turbulence_intensity: ti,
  };

  if (!isNum(r["length"]) || !isNum(r["area"])) return null;
  const reference: CaseCreate["reference"] = { length: r["length"], area: r["area"] };

  const out: CaseCreate = { name, geometry, domain, flow, reference };
  if (s !== undefined && s !== null) {
    if (!isObj(s)) return null;
    const solver: SolverSpec = { ...DEFAULT_SOLVER };
    for (const k of ["max_steps", "force_read_interval", "mesh_refinement_level"] as const) {
      if (s[k] === undefined) continue;
      if (!isNum(s[k])) return null;
      solver[k] = s[k];
    }
    if (s["backend"] !== undefined) {
      if (s["backend"] !== "lbm_wasm" && s["backend"] !== "lbm_tauri" && s["backend"] !== "openfoam") return null;
      solver.backend = s["backend"];
    }
    out.solver = solver;
  }
  return out;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** `[x, y, z]`, `null` (немає) або `undefined` (некоректне значення). */
function vec3OrNull(v: unknown): [number, number, number] | null | undefined {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length !== 3) return undefined;
  const [x, y, z] = v as unknown[];
  return isNum(x) && isNum(y) && isNum(z) ? [x, y, z] : undefined;
}
