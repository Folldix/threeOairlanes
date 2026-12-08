import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { AIR_NU, cylinderCase, sphereCase, velocityForRe } from "./case";

export type ExampleId = "cylinder" | "sphere" | "naca0012" | "ahmed";

export interface ExampleDef {
  id: ExampleId;
  title: string;
  description: string;
  /** Файл STL у `public/examples/` для мешів. */
  file?: string;
  /** Довжина моделі вздовж потоку, м (для мешів). */
  lengthM?: number;
  /** Re за довжиною моделі. */
  re: number;
  /** Орієнтовний еталон Cd для підказки (низький Re, наближено). */
  referenceCd?: string;
}

export const EXAMPLES: readonly ExampleDef[] = [
  { id: "sphere", title: "Сфера", description: "D = 5 см, Re = 100, осесиметричне обтікання.", re: 100, referenceCd: "Cd ≈ 1.09" },
  { id: "cylinder", title: "Циліндр", description: "D = 5 см, Re = 100, квазі-2D екструзія між стінками труби.", re: 100, referenceCd: "Cd ≈ 1.3–1.4" },
  { id: "naca0012", title: "NACA 0012", description: "Крило, хорда 10 см, розмах 1.5 хорди, Re = 100.", file: "/examples/naca0012.stl", lengthM: 0.1, re: 100 },
  { id: "ahmed", title: "Ahmed body", description: "Тіло Ахмеда 25°, масштаб 1:4, Re = 100 (стабільність LBM на гострих кромках).", file: "/examples/ahmed.stl", lengthM: 0.261, re: 100 },
];

export const exampleById = (id: ExampleId): ExampleDef => EXAMPLES.find((e) => e.id === id) ?? EXAMPLES[0]!;

/** Кейс для прикладів-примітивів; для мешів повертає `null` (кейс будується після завантаження STL). */
export function primitiveExampleCase(id: ExampleId): CaseCreate | null {
  const e = exampleById(id);
  if (id === "sphere") return sphereCase({ name: "Сфера, Re≈100", diameter: 0.05, velocity: velocityForRe(e.re, 0.05, AIR_NU) });
  if (id === "cylinder") return cylinderCase({ name: "Циліндр, Re≈100", diameter: 0.05, velocity: velocityForRe(e.re, 0.05, AIR_NU) });
  return null;
}
