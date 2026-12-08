import type {
  Case, CaseCreate, Geometry, GeometryCreate, GeometryUpload, Project, ProjectCreate, Result, Run, RunCreate,
} from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`HTTP ${status}`);
    this.name = "ApiError";
  }
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Заголовок `X-User-Id` (потрібен для 409-правила «одна активна задача на користувача»). */
  userId?: string;
}

export function createApiClient(opts: ApiClientOptions = {}) {
  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (opts.userId) headers["X-User-Id"] = opts.userId;
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    const res = await doFetch(`${base}${path}`, init);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    if (!res.ok) throw new ApiError(res.status, parsed);
    return parsed as T;
  }

  const id = encodeURIComponent;
  return {
    listProjects: () => req<Project[]>("GET", "/api/projects"),
    createProject: (b: ProjectCreate) => req<Project>("POST", "/api/projects", b),
    getProject: (projectId: string) => req<Project>("GET", `/api/projects/${id(projectId)}`),
    listCases: (projectId: string) => req<Case[]>("GET", `/api/projects/${id(projectId)}/cases`),
    createCase: (projectId: string, b: CaseCreate) =>
      req<Case>("POST", `/api/projects/${id(projectId)}/cases`, b),
    getCase: (caseId: string) => req<Case>("GET", `/api/cases/${id(caseId)}`),
    createGeometry: (b: GeometryCreate) => req<GeometryUpload>("POST", "/api/geometries", b),
    /** 422: `body.detail` = StlValidation. */
    completeGeometryUpload: (geometryId: string) =>
      req<Geometry>("POST", `/api/geometries/${id(geometryId)}/complete`),
    getGeometry: (geometryId: string) => req<Geometry>("GET", `/api/geometries/${id(geometryId)}`),
    /** 409, якщо вже є активна задача; приймає лише backend `openfoam`. */
    createRun: (caseId: string, b?: RunCreate) =>
      req<Run>("POST", `/api/cases/${id(caseId)}/runs`, b ?? null),
    getRun: (runId: string) => req<Run>("GET", `/api/runs/${id(runId)}`),
    cancelRun: (runId: string) => req<Run>("DELETE", `/api/runs/${id(runId)}`),
    getRunResult: (runId: string) => req<Result>("GET", `/api/runs/${id(runId)}/result`),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** PUT файлу на presigned URL (MinIO), без JSON-обгортки; тіло — Blob/ArrayBuffer. */
export async function uploadToPresignedUrl(
  upload: Pick<GeometryUpload, "upload_url" | "upload_headers">,
  body: Blob | ArrayBuffer,
  doFetch: typeof fetch = (...a) => fetch(...a),
): Promise<void> {
  const res = await doFetch(upload.upload_url, { method: "PUT", headers: upload.upload_headers ?? {}, body });
  if (!res.ok) throw new ApiError(res.status, await res.text());
}
