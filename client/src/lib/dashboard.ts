import type { Deployment } from "../../../shared/plan";

export type NormalizedStatus = "queued" | "building" | "deploying" | "live" | "failed" | "cancelled";
export type Provider = "vercel" | "render";
export type ComponentType = "frontend" | "backend";
export type DashboardProjectType = "frontend" | "backend" | "fullstack";

export type ProjectRecord = {
  id: string;
  userId: string;
  appProjectId: string;
  name: string;
  framework: string | null;
  projectType: DashboardProjectType;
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
  liveUrl: string | null;
  errorSummary: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type ProjectListItem = ProjectRecord & {
  overallStatus: NormalizedStatus;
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
  status?: NormalizedStatus | "";
  sort?: "newest" | "oldest";
  page?: number;
  pageSize?: number;
};

export class DashboardApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "DashboardApiError";
    this.status = status;
  }
}

async function fetchJson<T>(url: string, token: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: "same-origin",
    signal,
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new DashboardApiError(
      body?.error ?? "Could not load dashboard data. Please try again.",
      response.status,
    );
  }
  return (await response.json()) as T;
}

export function fetchDashboardOverview(token: string, signal?: AbortSignal) {
  return fetchJson<DashboardOverview>("/api/dashboard/overview", token, signal);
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
  if (params.sort) query.set("sort", params.sort);
  if (params.page) query.set("page", String(params.page));
  if (params.pageSize) query.set("pageSize", String(params.pageSize));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return fetchJson<ListProjectsResult>(`/api/dashboard/projects${suffix}`, token, signal);
}

export function fetchProjectDetails(token: string, projectId: string, signal?: AbortSignal) {
  return fetchJson<ProjectDetailsResult>(
    `/api/dashboard/projects/${encodeURIComponent(projectId)}`,
    token,
    signal,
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
    signal,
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
    signal,
  );
}
