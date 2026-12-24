import type { Deployment } from "../../../shared/plan";

export type NormalizedStatus = "queued" | "building" | "deploying" | "live" | "failed" | "cancelled";
export type EffectiveStatus = NormalizedStatus | "deleted";
export type DeletionOrigin = "oneclick" | "external" | "unknown";
export type HistoricalOutcome =
  | "previously_live"
  | "previously_failed"
  | "previously_cancelled"
  | "unfinished";
export type ProjectLifecycleFilter = "active" | "archived" | "deleted" | "all";
export type Provider = "vercel" | "render";
export type ComponentType = "frontend" | "backend";
export type DashboardProjectType = "frontend" | "backend" | "fullstack";
export type ProviderState = "unknown" | "active" | "missing" | "deleted";
export type DeploymentTriggerType = "upload" | "redeploy";
export type AuditOperationType =
  | "redeploy"
  | "rename"
  | "archive"
  | "restore"
  | "delete_provider"
  | "sync"
  | "connect_account"
  | "disconnect_local"
  | "disconnect_revoke";

export type ProjectRecord = {
  id: string;
  userId: string;
  appProjectId: string;
  name: string;
  framework: string | null;
  projectType: DashboardProjectType;
  vercelProjectId?: string | null;
  vercelProjectName?: string | null;
  vercelTeamId?: string | null;
  vercelHostingAccountId?: string | null;
  archivedAt?: string | null;
  providerDeletedAt?: string | null;
  providerState?: ProviderState;
  lastSyncedAt?: string | null;
  activeOperation?: "redeploy" | "delete" | null;
  createdAt: string;
  updatedAt: string;
};

export type ComponentDeploymentRecord = {
  id: string;
  projectId: string;
  appDeploymentId: string;
  provider: Provider;
  componentType: ComponentType;
  providerDeploymentId: string | null;
  providerResourceId: string | null;
  status: NormalizedStatus;
  effectiveStatus?: EffectiveStatus;
  historicalOutcome?: HistoricalOutcome | null;
  deletionOrigin?: DeletionOrigin | null;
  liveUrl: string | null;
  errorSummary: string | null;
  triggerType?: DeploymentTriggerType;
  sourceDeploymentId?: string | null;
  vercelProjectId?: string | null;
  teamId?: string | null;
  providerDeletedAt?: string | null;
  lastSyncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type DeploymentOperationRecord = {
  id: string;
  userId: string;
  projectId: string | null;
  provider: Provider;
  operation: AuditOperationType;
  status: "started" | "succeeded" | "failed" | "skipped";
  detail: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type ProjectListItem = ProjectRecord & {
  overallStatus: NormalizedStatus;
  effectiveStatus: EffectiveStatus;
  isDeleted: boolean;
  isPartiallyDeleted: boolean;
  deletionOrigin: DeletionOrigin | null;
  providers: Provider[];
  latestDeploymentAt: string | null;
  components: {
    frontend: ComponentDeploymentRecord | null;
    backend: ComponentDeploymentRecord | null;
  };
};

export type RecentDeploymentItem = {
  id: string;
  projectId: string;
  projectName: string;
  appDeploymentId: string;
  provider: Provider;
  componentType: ComponentType;
  status: NormalizedStatus;
  effectiveStatus: EffectiveStatus;
  historicalOutcome: HistoricalOutcome | null;
  deletionOrigin: DeletionOrigin | null;
  providerDeletedAt: string | null;
  liveUrl: string | null;
  errorSummary: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type DashboardOverview = {
  totalProjects: number;
  liveDeployments: number;
  inProgressDeployments: number;
  failedDeployments: number;
  archivedProjects?: number;
  deletedProjects?: number;
  providersUsed: Provider[];
  recentDeployments: RecentDeploymentItem[];
};

export type ListProjectsResult = {
  items: ProjectListItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

export type ProjectDetailsResult = {
  project: ProjectRecord;
  overallStatus: NormalizedStatus;
  effectiveStatus: EffectiveStatus;
  isDeleted: boolean;
  isPartiallyDeleted: boolean;
  deletionOrigin: DeletionOrigin | null;
  providers: Provider[];
  components: {
    frontend: ComponentDeploymentRecord | null;
    backend: ComponentDeploymentRecord | null;
  };
  latestDeploymentAt: string | null;
};

export type ProjectDeploymentsResult = {
  items: ComponentDeploymentRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

export type ListProjectsParams = {
  search?: string;
  provider?: Provider | "";
  status?: EffectiveStatus | "";
  lifecycle?: ProjectLifecycleFilter;
  archived?: "exclude" | "include" | "only";
  sort?: "newest" | "oldest";
  page?: number;
  pageSize?: number;
};

export type RedeployStartResult = {
  deploymentId: string;
  recordId: string;
  providerDeploymentId: string | null;
  status: string;
  deduped: boolean;
};

export type SyncProjectResult = {
  projectId: string;
  outcome: "synced" | "deleted" | "reconnect_required" | "rate_limited" | "transient_error" | "skipped";
  providerState: ProviderState;
  lastSyncedAt: string | null;
  updatedDeployments: number;
  note?: string;
  retryAfterSec?: number;
};

export type SyncDashboardResult = {
  results: SyncProjectResult[];
  syncedCount: number;
  deletedCount: number;
  reconnectRequired: boolean;
  rateLimited: boolean;
  lastSyncedAt: string;
  note?: string;
};

export type DeleteVercelResult = {
  ok: true;
  alreadyDeleted: boolean;
  project: ProjectRecord;
  message: string;
};

export class DashboardApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly requiresReupload?: boolean;
  readonly reconnectRequired?: boolean;
  readonly retryAfterSec?: number;

  constructor(
    message: string,
    status: number,
    meta: { code?: string; requiresReupload?: boolean; reconnectRequired?: boolean; retryAfterSec?: number } = {},
  ) {
    super(message);
    this.name = "DashboardApiError";
    this.status = status;
    this.code = meta.code;
    this.requiresReupload = meta.requiresReupload;
    this.reconnectRequired = meta.reconnectRequired;
    this.retryAfterSec = meta.retryAfterSec;
  }
}

async function fetchJson<T>(
  url: string,
  token: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<T> {
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: "same-origin",
    signal: options.signal,
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
      code?: string;
      requiresReupload?: boolean;
      reconnectRequired?: boolean;
      retryAfterSec?: number;
    } | null;
    throw new DashboardApiError(
      body?.error ?? "Request failed. Please try again.",
      response.status,
      {
        code: body?.code,
        requiresReupload: body?.requiresReupload,
        reconnectRequired: body?.reconnectRequired,
        retryAfterSec: body?.retryAfterSec,
      },
    );
  }
  return (await response.json()) as T;
}

export function fetchDashboardOverview(token: string, signal?: AbortSignal) {
  return fetchJson<DashboardOverview>("/api/dashboard/overview", token, { signal });
}

export function fetchDashboardProjects(
  token: string,
  params: ListProjectsParams,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.search?.trim()) query.set("search", params.search.trim());
  if (params.provider) query.set("provider", params.provider);
  if (params.status) query.set("status", params.status);
  if (params.lifecycle) query.set("lifecycle", params.lifecycle);
  if (params.archived) query.set("archived", params.archived);
  if (params.sort) query.set("sort", params.sort);
  if (params.page) query.set("page", String(params.page));
  if (params.pageSize) query.set("pageSize", String(params.pageSize));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return fetchJson<ListProjectsResult>(`/api/dashboard/projects${suffix}`, token, { signal });
}

export function fetchProjectDetails(token: string, projectId: string, signal?: AbortSignal) {
  return fetchJson<ProjectDetailsResult>(
    `/api/dashboard/projects/${encodeURIComponent(projectId)}`,
    token,
    { signal },
  );
}

export function fetchProjectDeployments(
  token: string,
  projectId: string,
  page = 1,
  pageSize = 10,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  return fetchJson<ProjectDeploymentsResult>(
    `/api/dashboard/projects/${encodeURIComponent(projectId)}/deployments?${query.toString()}`,
    token,
    { signal },
  );
}

export function fetchProjectOperations(
  token: string,
  projectId: string,
  limit = 15,
  signal?: AbortSignal,
) {
  return fetchJson<{ items: DeploymentOperationRecord[] }>(
    `/api/dashboard/projects/${encodeURIComponent(projectId)}/operations?limit=${limit}`,
    token,
    { signal },
  );
}

export function fetchRuntimeDeployment(
  token: string,
  appDeploymentId: string,
  signal?: AbortSignal,
) {
  return fetchJson<Deployment>(
    `/api/deployments/${encodeURIComponent(appDeploymentId)}`,
    token,
    { signal },
  );
}

export function renameDashboardProject(token: string, projectId: string, name: string) {
  return fetchJson<{ project: ProjectRecord }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    token,
    { method: "PATCH", body: { name } },
  );
}

export function archiveDashboardProject(token: string, projectId: string) {
  return fetchJson<{ project: ProjectRecord }>(
    `/api/projects/${encodeURIComponent(projectId)}/archive`,
    token,
    { method: "POST" },
  );
}

export function restoreDashboardProject(token: string, projectId: string) {
  return fetchJson<{ project: ProjectRecord }>(
    `/api/projects/${encodeURIComponent(projectId)}/restore`,
    token,
    { method: "POST" },
  );
}

export function redeployVercelProject(
  token: string,
  projectId: string,
  options: { sourceDeploymentId?: string; idempotencyKey?: string } = {},
) {
  return fetchJson<RedeployStartResult>(
    `/api/projects/${encodeURIComponent(projectId)}/redeploy`,
    token,
    {
      method: "POST",
      body: {
        ...(options.sourceDeploymentId ? { sourceDeploymentId: options.sourceDeploymentId } : {}),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      },
      headers: options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined,
    },
  );
}

export function deleteHostedVercelProject(
  token: string,
  projectId: string,
  confirmName: string,
) {
  return fetchJson<DeleteVercelResult>(
    `/api/projects/${encodeURIComponent(projectId)}/vercel`,
    token,
    { method: "DELETE", body: { confirmName } },
  );
}

export function syncDashboardProject(token: string, projectId: string) {
  return fetchJson<SyncProjectResult>(
    `/api/projects/${encodeURIComponent(projectId)}/sync`,
    token,
    { method: "POST" },
  );
}

export function syncAllDashboardProjects(token: string, mode: "manual" | "auto" = "manual") {
  return fetchJson<SyncDashboardResult>("/api/dashboard/sync", token, {
    method: "POST",
    body: { mode },
  });
}
