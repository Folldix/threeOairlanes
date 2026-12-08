// Типи — лише псевдоніми над згенерованою схемою (src/schema.d.ts, `pnpm gen:api`).
import type { components } from "./schema";

type S = components["schemas"];

export type Case = S["Case"];
export type CaseCreate = S["CaseCreate"];
export type Project = S["Project"];
export type ProjectCreate = S["ProjectCreate"];
export type Run = S["Run"];
export type RunCreate = S["RunCreate"];
export type RunStatus = S["RunStatus"];
export type Result = S["Result"];
export type ForceSample = S["ForceSample"];
export type DomainSpec = S["DomainSpec"];
export type FlowSpec = S["FlowSpec"];
export type ReferenceSpec = S["ReferenceSpec"];
export type SolverSpec = S["SolverSpec"];
export type SolverBackendKind = S["SolverBackendKind"];
export type CylinderPrimitive = S["CylinderPrimitive"];
export type SpherePrimitive = S["SpherePrimitive"];
export type GeometryRef = S["GeometryRef"];
export type CaseGeometry = CaseCreate["geometry"];
export type Geometry = S["Geometry"];
export type GeometryCreate = S["GeometryCreate"];
export type GeometryUpload = S["GeometryUpload"];
export type GeometryFormat = S["GeometryFormat"];
export type StlValidation = S["StlValidation"];
export type ArtifactLinks = S["ArtifactLinks"];
export type SliceLinks = S["SliceLinks"];
/** Тип WS-події береться зі згенерованої схеми (`GET /api/schemas/run-event`). */
export type RunEvent = S["RunEvent"];
