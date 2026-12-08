import type { Case, CaseCreate, Project, ProjectCreate, Result, Run, RunCreate } from "./types";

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
}

export function createApiClient(opts: ApiClientOptions = {}) {
  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = { method, headers: { Accept: "application/json" } };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { ...init.headers, "Content-Type": "application/json" };
    }
    const res = await doFetch(`${base}${path}`, init);
    const text = await res.text();
    const parsed: unknown = text ? JSON.parse(text) : undefined;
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
    createRun: (caseId: string, b?: RunCreate) =>
      req<Run>("POST", `/api/cases/${id(caseId)}/runs`, b ?? null),
    getRun: (runId: string) => req<Run>("GET", `/api/runs/${id(runId)}`),
    getRunResult: (runId: string) => req<Result>("GET", `/api/runs/${id(runId)}/result`),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
