import {
  aggregateEffectiveProjectStatus,
  aggregateProjectStatus,
  canTransitionStatus,
  getEffectiveComponentStatus,
  getHistoricalOutcome,
  inferDeletionOrigin,
  isComponentDeleted,
  isProjectFullyDeleted,
  isProjectPartiallyDeleted,
  isTerminalStatus,
  safeHttpUrl,
  sanitizeErrorSummary,
  type ComponentType,
  type DashboardProjectType,
  type DeletionOrigin,
  type EffectiveStatus,
  type HistoricalOutcome,
  type NormalizedStatus,
  type Provider,
} from "./status.js";
import { getSupabaseAdminClient, isSupabaseAdminConfigured } from "./supabaseAdmin.js";

export type ProviderState = "unknown" | "active" | "missing" | "deleted";
export type ProjectOperation = "redeploy" | "delete";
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
export type AuditOperationStatus = "started" | "succeeded" | "failed" | "skipped";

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
  vercelProviderAccountId?: string | null;
  archivedAt?: string | null;
  providerDeletedAt?: string | null;
  providerState?: ProviderState;
  lastSyncedAt?: string | null;
  activeOperation?: ProjectOperation | null;
  activeOperationStartedAt?: string | null;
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
  idempotencyKey?: string | null;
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
  status: AuditOperationStatus;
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

export type ProjectLifecycleFilter = "active" | "archived" | "deleted" | "all";

export type ListProjectsQuery = {
  search?: string;
  provider?: Provider;
  status?: EffectiveStatus;
  lifecycle?: ProjectLifecycleFilter;
  archived?: "exclude" | "include" | "only";
  sort?: "newest" | "oldest";
  page?: number;
  pageSize?: number;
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

export type UpsertProjectInput = {
  userId: string;
  appProjectId: string;
  name: string;
  framework: string | null;
  projectType: DashboardProjectType;
};

export type CreateDeploymentComponentInput = {
  provider: Provider;
  componentType: ComponentType;
  status?: NormalizedStatus;
};

export type UpdateComponentPatch = {
  status?: NormalizedStatus;
  providerDeploymentId?: string | null;
  providerResourceId?: string | null;
  vercelProjectId?: string | null;
  teamId?: string | null;
  hostingAccountId?: string | null;
  providerAccountId?: string | null;
  liveUrl?: string | null;
  errorSummary?: string | null;
  completedAt?: string | null;
  providerDeletedAt?: string | null;
  lastSyncedAt?: string | null;
  extraSecrets?: string[];
};

export type UpdateProjectPatch = {
  name?: string;
  vercelProjectId?: string | null;
  vercelProjectName?: string | null;
  vercelTeamId?: string | null;
  vercelHostingAccountId?: string | null;
  vercelProviderAccountId?: string | null;
  archivedAt?: string | null;
  providerDeletedAt?: string | null;
  providerState?: ProviderState;
  lastSyncedAt?: string | null;
};

export type CreateRedeployRowInput = {
  userId: string;
  projectId: string;
  appDeploymentId: string;
  sourceDeploymentId: string;
  providerDeploymentId: string | null;
  providerResourceId: string | null;
  vercelProjectId: string | null;
  teamId: string | null;
  idempotencyKey?: string | null;
  status?: NormalizedStatus;
  liveUrl?: string | null;
};

export interface DashboardRepository {
  isConfigured(): boolean;
  upsertProject(input: UpsertProjectInput): Promise<ProjectRecord>;
  createDeploymentRows(
    userId: string,
    projectId: string,
    appDeploymentId: string,
    components: CreateDeploymentComponentInput[],
  ): Promise<ComponentDeploymentRecord[]>;
  updateComponentDeployment(
    userId: string,
    appDeploymentId: string,
    provider: Provider,
    componentType: ComponentType,
    patch: UpdateComponentPatch,
  ): Promise<ComponentDeploymentRecord | null>;
  getOverview(userId: string): Promise<DashboardOverview>;
  listProjects(userId: string, query: ListProjectsQuery): Promise<ListProjectsResult>;
  getProjectDetails(userId: string, projectId: string): Promise<ProjectDetailsResult | null>;
  getProjectDeployments(
    userId: string,
    projectId: string,
    page?: number,
    pageSize?: number,
  ): Promise<ProjectDeploymentsResult | null>;
  // Phase 3 management & sync methods (optional on legacy minimal test mocks).
  getProjectWithDeployments?(
    userId: string,
    projectId: string,
  ): Promise<{ project: ProjectRecord; deployments: ComponentDeploymentRecord[] } | null>;
  listUserProjectsForSync?(
    userId: string,
    limit?: number,
  ): Promise<Array<{ project: ProjectRecord; deployments: ComponentDeploymentRecord[] }>>;
  listInProgressVercelDeployments?(
    olderThanIso: string,
    limit?: number,
  ): Promise<Array<{ userId: string; project: ProjectRecord; deployment: ComponentDeploymentRecord }>>;
  updateProjectMetadata?(
    userId: string,
    projectId: string,
    patch: UpdateProjectPatch,
  ): Promise<ProjectRecord | null>;
  tryAcquireOperationLock?(
    userId: string,
    projectId: string,
    operation: ProjectOperation,
    staleMs?: number,
  ): Promise<boolean>;
  releaseOperationLock?(
    userId: string,
    projectId: string,
    operation: ProjectOperation,
  ): Promise<void>;
  hasActiveOperationForUser?(userId: string, staleMs?: number): Promise<boolean>;
  findDeploymentByIdempotencyKey?(
    userId: string,
    projectId: string,
    idempotencyKey: string,
  ): Promise<ComponentDeploymentRecord | null>;
  createRedeployRow?(input: CreateRedeployRowInput): Promise<ComponentDeploymentRecord>;
  updateDeploymentById?(
    userId: string,
    deploymentId: string,
    patch: UpdateComponentPatch,
  ): Promise<ComponentDeploymentRecord | null>;
  recordOperation?(input: {
    userId: string;
    projectId: string | null;
    provider?: Provider;
    operation: AuditOperationType;
    status: AuditOperationStatus;
    idempotencyKey?: string | null;
    detail?: string | null;
  }): Promise<DeploymentOperationRecord | null>;
  updateOperation?(
    operationId: string,
    status: AuditOperationStatus,
    detail?: string | null,
  ): Promise<void>;
  listProjectOperations?(
    userId: string,
    projectId: string,
    limit?: number,
  ): Promise<DeploymentOperationRecord[]>;
}

type DbProjectRow = {
  id: string;
  user_id: string;
  app_project_id: string;
  name: string;
  framework: string | null;
  project_type: DashboardProjectType;
  vercel_project_id?: string | null;
  vercel_project_name?: string | null;
  vercel_team_id?: string | null;
  vercel_hosting_account_id?: string | null;
  vercel_provider_account_id?: string | null;
  archived_at?: string | null;
  provider_deleted_at?: string | null;
  provider_state?: ProviderState | null;
  last_synced_at?: string | null;
  active_operation?: ProjectOperation | null;
  active_operation_started_at?: string | null;
  created_at: string;
  updated_at: string;
};

type DbDeploymentRow = {
  id: string;
  project_id: string;
  app_deployment_id: string;
  provider: Provider;
  component_type: ComponentType;
  provider_deployment_id: string | null;
  provider_resource_id: string | null;
  status: NormalizedStatus;
  live_url: string | null;
  error_summary: string | null;
  trigger_type?: DeploymentTriggerType | null;
  source_deployment_id?: string | null;
  vercel_project_id?: string | null;
  team_id?: string | null;
  provider_deleted_at?: string | null;
  last_synced_at?: string | null;
  idempotency_key?: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type DbOperationRow = {
  id: string;
  user_id: string;
  project_id: string | null;
  provider: Provider;
  operation: AuditOperationType;
  status: AuditOperationStatus;
  detail: string | null;
  created_at: string;
  completed_at: string | null;
};

function mapProject(row: DbProjectRow): ProjectRecord {
  return {
    id: row.id,
    userId: row.user_id,
    appProjectId: row.app_project_id,
    name: row.name,
    framework: row.framework,
    projectType: row.project_type,
    vercelProjectId: row.vercel_project_id ?? null,
    vercelProjectName: row.vercel_project_name ?? null,
    vercelTeamId: row.vercel_team_id ?? null,
    vercelHostingAccountId: row.vercel_hosting_account_id ?? null,
    vercelProviderAccountId: row.vercel_provider_account_id ?? null,
    archivedAt: row.archived_at ?? null,
    providerDeletedAt: row.provider_deleted_at ?? null,
    providerState: row.provider_state ?? "unknown",
    lastSyncedAt: row.last_synced_at ?? null,
    activeOperation: row.active_operation ?? null,
    activeOperationStartedAt: row.active_operation_started_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDeployment(row: DbDeploymentRow): ComponentDeploymentRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    appDeploymentId: row.app_deployment_id,
    provider: row.provider,
    componentType: row.component_type,
    providerDeploymentId: row.provider_deployment_id,
    providerResourceId: row.provider_resource_id,
    status: row.status,
    liveUrl: row.live_url,
    errorSummary: row.error_summary,
    triggerType: row.trigger_type ?? "upload",
    sourceDeploymentId: row.source_deployment_id ?? null,
    vercelProjectId: row.vercel_project_id ?? null,
    teamId: row.team_id ?? null,
    providerDeletedAt: row.provider_deleted_at ?? null,
    lastSyncedAt: row.last_synced_at ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapOperation(row: DbOperationRow): DeploymentOperationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    provider: row.provider,
    operation: row.operation,
    status: row.status,
    detail: row.detail,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function isMissingColumnError(err: { code?: string } | null | undefined): boolean {
  return err?.code === "42703" || err?.code === "PGRST204";
}

function isMissingTableError(err: { code?: string } | null | undefined): boolean {
  return err?.code === "42P01" || err?.code === "PGRST205";
}

function enrichDeployment(
  dep: ComponentDeploymentRecord,
  project: ProjectRecord,
  projectOps: DeploymentOperationRecord[],
): ComponentDeploymentRecord {
  const deleted = isComponentDeleted(dep, project);
  const deletionOrigin = deleted && dep.provider === "vercel"
    ? inferDeletionOrigin(projectOps)
    : deleted
      ? "unknown"
      : null;
  return {
    ...dep,
    effectiveStatus: getEffectiveComponentStatus(dep, project),
    historicalOutcome: deleted ? getHistoricalOutcome(dep.status) : null,
    deletionOrigin,
  };
}

function latestByComponent(
  project: ProjectRecord,
  deployments: ComponentDeploymentRecord[],
  projectOps: DeploymentOperationRecord[] = [],
) {
  const sorted = [...deployments]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((dep) => enrichDeployment(dep, project, projectOps));
  const frontend = sorted.find((item) => item.componentType === "frontend") ?? null;
  const backend = sorted.find((item) => item.componentType === "backend") ?? null;
  const latestComponents = [frontend, backend].filter(
    (item): item is ComponentDeploymentRecord => item !== null,
  );
  const providers = Array.from(new Set(latestComponents.map((item) => item.provider)));
  const isDeleted = isProjectFullyDeleted(project, latestComponents);
  const isPartiallyDeleted = isProjectPartiallyDeleted(project, latestComponents);
  const overallStatus = aggregateProjectStatus(latestComponents);
  const effectiveStatus = aggregateEffectiveProjectStatus(project, latestComponents);
  const hasVercelDeleted =
    project.providerState === "deleted" ||
    latestComponents.some((c) => c.provider === "vercel" && isComponentDeleted(c, project));
  const deletionOrigin: DeletionOrigin | null = hasVercelDeleted
    ? inferDeletionOrigin(projectOps)
    : null;
  const latestDeploymentAt = sorted[0]?.createdAt ?? null;
  return {
    frontend,
    backend,
    providers,
    overallStatus,
    effectiveStatus,
    isDeleted,
    isPartiallyDeleted,
    deletionOrigin,
    latestDeploymentAt,
  };
}

export function buildProjectListItems(
  projects: ProjectRecord[],
  deployments: ComponentDeploymentRecord[],
  operations: DeploymentOperationRecord[] = [],
): ProjectListItem[] {
  const byProject = new Map<string, ComponentDeploymentRecord[]>();
  for (const dep of deployments) {
    const list = byProject.get(dep.projectId) ?? [];
    list.push(dep);
    byProject.set(dep.projectId, list);
  }
  const opsByProject = new Map<string, DeploymentOperationRecord[]>();
  for (const op of operations) {
    if (!op.projectId) continue;
    const list = opsByProject.get(op.projectId) ?? [];
    list.push(op);
    opsByProject.set(op.projectId, list);
  }

  return projects.map((project) => {
    const summary = latestByComponent(
      project,
      byProject.get(project.id) ?? [],
      opsByProject.get(project.id) ?? [],
    );
    return {
      ...project,
      overallStatus: summary.overallStatus,
      effectiveStatus: summary.effectiveStatus,
      isDeleted: summary.isDeleted,
      isPartiallyDeleted: summary.isPartiallyDeleted,
      deletionOrigin: summary.deletionOrigin,
      providers: summary.providers,
      latestDeploymentAt: summary.latestDeploymentAt,
      components: {
        frontend: summary.frontend,
        backend: summary.backend,
      },
    };
  });
}

function resolveLifecycleFilter(query: ListProjectsQuery): ProjectLifecycleFilter {
  if (query.lifecycle) return query.lifecycle;
  if (query.archived === "only") return "archived";
  if (query.archived === "include") return "all";
  return "active";
}

export function filterAndPaginateProjects(
  items: ProjectListItem[],
  query: ListProjectsQuery,
): ListProjectsResult {
  const search = query.search?.trim().toLowerCase() ?? "";
  const pageSize = Math.min(50, Math.max(1, Math.floor(query.pageSize ?? 10)));
  const requestedPage = Math.max(1, Math.floor(query.page ?? 1));

  let filtered = items;
  const lifecycle = resolveLifecycleFilter(query);
  if (lifecycle === "active") {
    filtered = filtered.filter((item) => !item.isDeleted && !item.archivedAt);
  } else if (lifecycle === "archived") {
    filtered = filtered.filter((item) => Boolean(item.archivedAt));
  } else if (lifecycle === "deleted") {
    filtered = filtered.filter((item) => item.isDeleted);
  }
  if (search) {
    filtered = filtered.filter(
      (item) =>
        item.name.toLowerCase().includes(search) ||
        (item.framework?.toLowerCase().includes(search) ?? false),
    );
  }
  if (query.provider) {
    filtered = filtered.filter((item) => item.providers.includes(query.provider!));
  }
  if (query.status) {
    filtered = filtered.filter((item) => item.effectiveStatus === query.status);
  }

  const direction = query.sort === "oldest" ? 1 : -1;
  filtered = [...filtered].sort((a, b) => {
    const timeA = Date.parse(a.latestDeploymentAt ?? a.updatedAt);
    const timeB = Date.parse(b.latestDeploymentAt ?? b.updatedAt);
    return (timeA - timeB) * direction;
  });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;

  return {
    items: filtered.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    totalPages,
  };
}

/**
 * Computes dashboard counts without double-counting:
 *   - Active projects: non-deleted, non-archived projects.
 *   - Archived: non-deleted projects with archivedAt set.
 *   - Deleted: fully deleted projects (including archived-and-deleted, because
 *     provider deletion takes precedence for current availability).
 *   - Live / In progress / Failed: counted ONLY from surviving (non-deleted)
 *     latest components on active projects. Deleted deployments are never
 *     counted as live or failed.
 */
export function computeDashboardOverview(
  projects: ProjectRecord[],
  deployments: ComponentDeploymentRecord[],
  operations: DeploymentOperationRecord[] = [],
): DashboardOverview {
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const opsByProject = new Map<string, DeploymentOperationRecord[]>();
  for (const op of operations) {
    if (!op.projectId) continue;
    const list = opsByProject.get(op.projectId) ?? [];
    list.push(op);
    opsByProject.set(op.projectId, list);
  }

  const allItems = buildProjectListItems(projects, deployments, operations);
  const activeItems = allItems.filter((item) => !item.isDeleted && !item.archivedAt);
  const archivedProjects = allItems.filter((item) => !item.isDeleted && Boolean(item.archivedAt)).length;
  const deletedProjects = allItems.filter((item) => item.isDeleted).length;

  const survivingActiveComponents = activeItems.flatMap((item) =>
    [item.components.frontend, item.components.backend].filter(
      (c): c is ComponentDeploymentRecord => c !== null && !isComponentDeleted(c, item),
    ),
  );

  const liveDeployments = survivingActiveComponents.filter((c) => c.status === "live").length;
  const inProgressDeployments = survivingActiveComponents.filter(
    (c) => c.status === "queued" || c.status === "building" || c.status === "deploying",
  ).length;
  const failedDeployments = survivingActiveComponents.filter(
    (c) => c.status === "failed" || c.status === "cancelled",
  ).length;
  const providersUsed = Array.from(new Set(deployments.map((d) => d.provider)));

  const recentDeployments: RecentDeploymentItem[] = [...deployments]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 8)
    .map((d) => {
      const parent = projectById.get(d.projectId);
      const deleted = isComponentDeleted(d, parent);
      const deletionOrigin = deleted && d.provider === "vercel"
        ? inferDeletionOrigin(opsByProject.get(d.projectId) ?? [])
        : deleted
          ? "unknown"
          : null;
      return {
        id: d.id,
        projectId: d.projectId,
        projectName: parent?.name ?? "Project",
        appDeploymentId: d.appDeploymentId,
        provider: d.provider,
        componentType: d.componentType,
        status: d.status,
        effectiveStatus: deleted ? "deleted" : d.status,
        historicalOutcome: deleted ? getHistoricalOutcome(d.status) : null,
        deletionOrigin,
        providerDeletedAt: d.providerDeletedAt ?? (deleted ? parent?.providerDeletedAt ?? null : null),
        liveUrl: d.liveUrl,
        errorSummary: d.errorSummary,
        createdAt: d.createdAt,
        completedAt: d.completedAt,
      };
    });

  return {
    totalProjects: activeItems.length,
    liveDeployments,
    inProgressDeployments,
    failedDeployments,
    archivedProjects,
    deletedProjects,
    providersUsed,
    recentDeployments,
  };
}

export function createSupabaseDashboardRepository(): DashboardRepository {
  const requireClient = () => {
    const client = getSupabaseAdminClient();
    if (!client) {
      throw new Error("Dashboard database is not configured.");
    }
    return client;
  };

  async function fetchUserData(userId: string) {
    const client = requireClient();
    const { data: projectRows, error: projectErr } = await client
      .from("projects")
      .select("*")
      .eq("user_id", userId)
      .order("updated_at", { ascending: false });

    if (projectErr) throw new Error("Failed to read projects.");
    const projects = (projectRows as DbProjectRow[]).map(mapProject);
    if (projects.length === 0) {
      return {
        projects,
        deployments: [] as ComponentDeploymentRecord[],
        operations: [] as DeploymentOperationRecord[],
      };
    }

    const projectIds = projects.map((p) => p.id);
    const [{ data: depRows, error: depErr }, { data: opRows, error: opErr }] = await Promise.all([
      client
        .from("deployments")
        .select("*")
        .in("project_id", projectIds)
        .order("created_at", { ascending: false }),
      client
        .from("deployment_operations")
        .select("*")
        .eq("user_id", userId)
        .in("project_id", projectIds)
        .in("operation", ["delete_provider", "sync"])
        .eq("status", "succeeded")
        .order("created_at", { ascending: false }),
    ]);

    if (depErr) throw new Error("Failed to read deployments.");
    const operations = opErr && isMissingTableError(opErr)
      ? []
      : ((opRows ?? []) as DbOperationRow[]).map(mapOperation);
    return {
      projects,
      deployments: (depRows as DbDeploymentRow[]).map(mapDeployment),
      operations,
    };
  }

  return {
    isConfigured: isSupabaseAdminConfigured,

    async upsertProject(input) {
      const client = requireClient();
      const { data, error } = await client
        .from("projects")
        .upsert(
          {
            user_id: input.userId,
            app_project_id: input.appProjectId,
            name: input.name.trim().slice(0, 120) || "project",
            framework: input.framework ? input.framework.slice(0, 100) : null,
            project_type: input.projectType,
          },
          { onConflict: "user_id,app_project_id" },
        )
        .select("*")
        .single();

      if (error || !data) throw new Error("Failed to save project record.");
      return mapProject(data as DbProjectRow);
    },

    async createDeploymentRows(userId, projectId, appDeploymentId, components) {
      const client = requireClient();
      // Defense in depth: verify project belongs to userId even with service_role.
      const { data: owned, error: ownerErr } = await client
        .from("projects")
        .select("id")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();
      if (ownerErr || !owned) throw new Error("Project ownership verification failed.");

      if (components.length === 0) return [];
      const rows = components.map((component) => ({
        project_id: projectId,
        app_deployment_id: appDeploymentId,
        provider: component.provider,
        component_type: component.componentType,
        status: component.status ?? "queued",
      }));

      const { data, error } = await client
        .from("deployments")
        .upsert(rows, {
          onConflict: "project_id,app_deployment_id,provider,component_type",
          ignoreDuplicates: true,
        })
        .select("*");

      if (error) throw new Error("Failed to create deployment records.");
      return ((data ?? []) as DbDeploymentRow[]).map(mapDeployment);
    },

    async updateComponentDeployment(userId, appDeploymentId, provider, componentType, patch) {
      const client = requireClient();
      const { data: existing, error: fetchErr } = await client
        .from("deployments")
        .select("*, projects!inner(user_id)")
        .eq("app_deployment_id", appDeploymentId)
        .eq("provider", provider)
        .eq("component_type", componentType)
        .eq("projects.user_id", userId)
        .maybeSingle();

      if (fetchErr) throw new Error("Failed to read deployment record.");
      if (!existing) return null;

      const current = mapDeployment(existing as DbDeploymentRow);
      const nextStatus = patch.status ?? current.status;
      const allowStatusChange = canTransitionStatus(current.status, nextStatus);
      const updatePayload: Record<string, unknown> = {};

      if (allowStatusChange && nextStatus !== current.status) {
        updatePayload.status = nextStatus;
        if (isTerminalStatus(nextStatus) && !current.completedAt) {
          updatePayload.completed_at = patch.completedAt ?? new Date().toISOString();
        }
      }
      if (patch.providerDeploymentId !== undefined && patch.providerDeploymentId !== current.providerDeploymentId) {
        updatePayload.provider_deployment_id = patch.providerDeploymentId
          ? patch.providerDeploymentId.slice(0, 200)
          : null;
      }
      if (patch.providerResourceId !== undefined && patch.providerResourceId !== current.providerResourceId) {
        updatePayload.provider_resource_id = patch.providerResourceId
          ? patch.providerResourceId.slice(0, 200)
          : null;
      }
      if (patch.liveUrl !== undefined) {
        const sanitized = safeHttpUrl(patch.liveUrl);
        if (sanitized !== current.liveUrl) updatePayload.live_url = sanitized;
      }
      if (patch.errorSummary !== undefined && (allowStatusChange || !isTerminalStatus(current.status))) {
        const sanitized = patch.errorSummary
          ? sanitizeErrorSummary(patch.errorSummary, patch.extraSecrets)
          : null;
        if (sanitized !== current.errorSummary) updatePayload.error_summary = sanitized;
      }

      const phase3Payload: Record<string, unknown> = {};
      if (patch.vercelProjectId !== undefined && patch.vercelProjectId !== current.vercelProjectId) {
        phase3Payload.vercel_project_id = patch.vercelProjectId ? patch.vercelProjectId.slice(0, 200) : null;
      }
      if (patch.teamId !== undefined && patch.teamId !== current.teamId) {
        phase3Payload.team_id = patch.teamId ? patch.teamId.slice(0, 200) : null;
      }
      if (patch.providerDeletedAt !== undefined && patch.providerDeletedAt !== current.providerDeletedAt) {
        phase3Payload.provider_deleted_at = patch.providerDeletedAt;
      }
      if (patch.lastSyncedAt !== undefined && patch.lastSyncedAt !== current.lastSyncedAt) {
        phase3Payload.last_synced_at = patch.lastSyncedAt;
      }

      const combinedPayload = { ...updatePayload, ...phase3Payload };
      if (Object.keys(combinedPayload).length === 0) return current;

      let { data: updated, error: updateErr } = await client
        .from("deployments")
        .update(combinedPayload)
        .eq("id", current.id)
        .select("*")
        .single();

      // Compatibility fallback before migration 003 is applied manually.
      if (updateErr && isMissingColumnError(updateErr) && Object.keys(phase3Payload).length > 0) {
        if (Object.keys(updatePayload).length === 0) return current;
        const retry = await client
          .from("deployments")
          .update(updatePayload)
          .eq("id", current.id)
          .select("*")
          .single();
        updated = retry.data;
        updateErr = retry.error;
      }

      if (updateErr || !updated) throw new Error("Failed to update deployment record.");

      // Opportunistically record verified Vercel project identity/account on the parent project.
      // L1: NEVER resurrect a deleted project back to "active" from a late deploy callback.
      if (
        provider === "vercel" &&
        (patch.vercelProjectId || patch.providerResourceId || patch.teamId || patch.hostingAccountId || patch.providerAccountId)
      ) {
        const baseProjectPatch: Record<string, unknown> = {};
        if (patch.vercelProjectId) {
          baseProjectPatch.vercel_project_id = patch.vercelProjectId.slice(0, 200);
          baseProjectPatch.provider_state = "active";
        }
        if (patch.providerResourceId) baseProjectPatch.vercel_project_name = patch.providerResourceId.slice(0, 200);
        if (patch.teamId !== undefined) baseProjectPatch.vercel_team_id = patch.teamId ? patch.teamId.slice(0, 200) : null;
        if (patch.hostingAccountId) baseProjectPatch.vercel_hosting_account_id = patch.hostingAccountId;

        const fullProjectPatch = patch.providerAccountId
          ? { ...baseProjectPatch, vercel_provider_account_id: patch.providerAccountId.slice(0, 200) }
          : baseProjectPatch;

        if (Object.keys(fullProjectPatch).length > 0) {
          const { error: projErr } = await client
            .from("projects")
            .update(fullProjectPatch)
            .eq("id", current.projectId)
            .eq("user_id", userId)
            .neq("provider_state", "deleted");

          // Compatibility fallback before migration 004 adds vercel_provider_account_id.
          if (projErr && isMissingColumnError(projErr) && patch.providerAccountId && Object.keys(baseProjectPatch).length > 0) {
            await client
              .from("projects")
              .update(baseProjectPatch)
              .eq("id", current.projectId)
              .eq("user_id", userId)
              .neq("provider_state", "deleted")
              .then(() => undefined, () => undefined);
          }
        }
      }

      return mapDeployment(updated as DbDeploymentRow);
    },

    async getOverview(userId) {
      const { projects, deployments, operations } = await fetchUserData(userId);
      return computeDashboardOverview(projects, deployments, operations);
    },

    async listProjects(userId, query) {
      const { projects, deployments, operations } = await fetchUserData(userId);
      const items = buildProjectListItems(projects, deployments, operations);
      return filterAndPaginateProjects(items, query);
    },

    async getProjectDetails(userId, projectId) {
      const client = requireClient();
      const { data: projectRow, error: projectErr } = await client
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();

      if (projectErr) throw new Error("Failed to read project details.");
      if (!projectRow) return null;

      const [{ data: depRows, error: depErr }, { data: opRows, error: opErr }] = await Promise.all([
        client
          .from("deployments")
          .select("*")
          .eq("project_id", projectId)
          .order("created_at", { ascending: false }),
        client
          .from("deployment_operations")
          .select("*")
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .in("operation", ["delete_provider", "sync"])
          .eq("status", "succeeded")
          .order("created_at", { ascending: false }),
      ]);

      if (depErr) throw new Error("Failed to read project deployments.");
      const project = mapProject(projectRow as DbProjectRow);
      const ops = opErr && isMissingTableError(opErr)
        ? []
        : ((opRows ?? []) as DbOperationRow[]).map(mapOperation);
      const summary = latestByComponent(
        project,
        (depRows as DbDeploymentRow[]).map(mapDeployment),
        ops,
      );
      return {
        project,
        overallStatus: summary.overallStatus,
        effectiveStatus: summary.effectiveStatus,
        isDeleted: summary.isDeleted,
        isPartiallyDeleted: summary.isPartiallyDeleted,
        deletionOrigin: summary.deletionOrigin,
        providers: summary.providers,
        components: { frontend: summary.frontend, backend: summary.backend },
        latestDeploymentAt: summary.latestDeploymentAt,
      };
    },

    async getProjectDeployments(userId, projectId, page = 1, pageSize = 10) {
      const client = requireClient();
      const { data: owned, error: ownerErr } = await client
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();
      if (ownerErr) throw new Error("Failed to verify project ownership.");
      if (!owned) return null;

      const project = mapProject(owned as DbProjectRow);
      const safeSize = Math.min(50, Math.max(1, Math.floor(pageSize)));
      const safePage = Math.max(1, Math.floor(page));
      const from = (safePage - 1) * safeSize;
      const to = from + safeSize - 1;

      const [{ data: depRows, error: depErr, count }, { data: opRows, error: opErr }] = await Promise.all([
        client
          .from("deployments")
          .select("*", { count: "exact" })
          .eq("project_id", projectId)
          .order("created_at", { ascending: false })
          .range(from, to),
        client
          .from("deployment_operations")
          .select("*")
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .in("operation", ["delete_provider", "sync"])
          .eq("status", "succeeded")
          .order("created_at", { ascending: false }),
      ]);

      if (depErr) throw new Error("Failed to read deployment history.");
      const ops = opErr && isMissingTableError(opErr)
        ? []
        : ((opRows ?? []) as DbOperationRow[]).map(mapOperation);
      const total = count ?? 0;
      const totalPages = Math.max(1, Math.ceil(total / safeSize));
      return {
        items: ((depRows ?? []) as DbDeploymentRow[])
          .map(mapDeployment)
          .map((dep) => enrichDeployment(dep, project, ops)),
        total,
        page: Math.min(safePage, totalPages),
        pageSize: safeSize,
        totalPages,
      };
    },

    async getProjectWithDeployments(userId, projectId) {
      const client = requireClient();
      const { data: projectRow, error: projectErr } = await client
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();

      if (projectErr) throw new Error("Failed to read project.");
      if (!projectRow) return null;

      const { data: depRows, error: depErr } = await client
        .from("deployments")
        .select("*")
        .eq("project_id", projectId)
        .order("created_at", { ascending: false });

      if (depErr) throw new Error("Failed to read project deployments.");
      return {
        project: mapProject(projectRow as DbProjectRow),
        deployments: ((depRows ?? []) as DbDeploymentRow[]).map(mapDeployment),
      };
    },

    async listUserProjectsForSync(userId, limit = 20) {
      const { projects, deployments } = await fetchUserData(userId);
      const byProject = new Map<string, ComponentDeploymentRecord[]>();
      for (const dep of deployments) {
        const list = byProject.get(dep.projectId) ?? [];
        list.push(dep);
        byProject.set(dep.projectId, list);
      }
      return projects
        .filter((p) => p.providerState !== "deleted")
        .filter((p) => (byProject.get(p.id) ?? []).some((d) => d.provider === "vercel"))
        .slice(0, Math.min(50, Math.max(1, limit)))
        .map((project) => ({ project, deployments: byProject.get(project.id) ?? [] }));
    },

    async listInProgressVercelDeployments(olderThanIso, limit = 25) {
      const client = requireClient();
      const { data, error } = await client
        .from("deployments")
        .select("*, projects!inner(*)")
        .eq("provider", "vercel")
        .in("status", ["queued", "building", "deploying"])
        .lt("created_at", olderThanIso)
        .order("created_at", { ascending: true })
        .limit(limit);

      if (error || !data) return [];
      return (data as unknown as Array<DbDeploymentRow & { projects: DbProjectRow }>)
        .filter((row) => row.projects?.user_id && row.provider_deployment_id)
        .map((row) => ({
          userId: row.projects.user_id,
          project: mapProject(row.projects),
          deployment: mapDeployment(row),
        }));
    },

    async updateProjectMetadata(userId, projectId, patch) {
      const client = requireClient();
      const payload: Record<string, unknown> = {};
      if (patch.name !== undefined) payload.name = patch.name.trim().slice(0, 120);
      if (patch.vercelProjectId !== undefined) {
        payload.vercel_project_id = patch.vercelProjectId ? patch.vercelProjectId.slice(0, 200) : null;
      }
      if (patch.vercelProjectName !== undefined) {
        payload.vercel_project_name = patch.vercelProjectName ? patch.vercelProjectName.slice(0, 200) : null;
      }
      if (patch.vercelTeamId !== undefined) {
        payload.vercel_team_id = patch.vercelTeamId ? patch.vercelTeamId.slice(0, 200) : null;
      }
      if (patch.vercelHostingAccountId !== undefined) {
        payload.vercel_hosting_account_id = patch.vercelHostingAccountId;
      }
      if (patch.vercelProviderAccountId !== undefined) {
        payload.vercel_provider_account_id = patch.vercelProviderAccountId
          ? patch.vercelProviderAccountId.slice(0, 200)
          : null;
      }
      if (patch.archivedAt !== undefined) payload.archived_at = patch.archivedAt;
      if (patch.providerDeletedAt !== undefined) payload.provider_deleted_at = patch.providerDeletedAt;
      if (patch.providerState !== undefined) payload.provider_state = patch.providerState;
      if (patch.lastSyncedAt !== undefined) payload.last_synced_at = patch.lastSyncedAt;

      if (Object.keys(payload).length === 0) {
        const current = await this.getProjectWithDeployments?.(userId, projectId);
        return current?.project ?? null;
      }

      let { data, error } = await client
        .from("projects")
        .update(payload)
        .eq("id", projectId)
        .eq("user_id", userId)
        .select("*")
        .maybeSingle();

      // Compatibility fallback before migration 004 adds vercel_provider_account_id.
      if (error && isMissingColumnError(error) && "vercel_provider_account_id" in payload) {
        const { vercel_provider_account_id: _omitted, ...withoutIdentity } = payload;
        if (Object.keys(withoutIdentity).length === 0) {
          const current = await this.getProjectWithDeployments?.(userId, projectId);
          return current?.project ?? null;
        }
        const retry = await client
          .from("projects")
          .update(withoutIdentity)
          .eq("id", projectId)
          .eq("user_id", userId)
          .select("*")
          .maybeSingle();
        data = retry.data;
        error = retry.error;
      }

      if (error) {
        if (isMissingColumnError(error)) {
          throw new Error("Database migration 003 is required for project management actions.");
        }
        throw new Error("Failed to update project.");
      }
      return data ? mapProject(data as DbProjectRow) : null;
    },

    async tryAcquireOperationLock(userId, projectId, operation, staleMs = 15 * 60_000) {
      const client = requireClient();
      const nowIso = new Date().toISOString();
      const staleIso = new Date(Date.now() - staleMs).toISOString();
      const { data, error } = await client
        .from("projects")
        .update({
          active_operation: operation,
          active_operation_started_at: nowIso,
        })
        .eq("id", projectId)
        .eq("user_id", userId)
        .or(`active_operation.is.null,active_operation_started_at.lt.${staleIso}`)
        .select("id")
        .maybeSingle();

      if (error) {
        if (isMissingColumnError(error)) {
          throw new Error("Database migration 003 is required for project operations.");
        }
        throw new Error("Failed to acquire project operation lock.");
      }
      return Boolean(data);
    },

    async releaseOperationLock(userId, projectId, operation) {
      const client = requireClient();
      await client
        .from("projects")
        .update({ active_operation: null, active_operation_started_at: null })
        .eq("id", projectId)
        .eq("user_id", userId)
        .eq("active_operation", operation);
    },

    async hasActiveOperationForUser(userId, staleMs = 15 * 60_000) {
      const client = requireClient();
      const staleIso = new Date(Date.now() - staleMs).toISOString();
      const { data, error } = await client
        .from("projects")
        .select("id")
        .eq("user_id", userId)
        .not("active_operation", "is", null)
        .gte("active_operation_started_at", staleIso)
        .limit(1);
      if (error) {
        if (isMissingColumnError(error)) return false;
        throw new Error("Failed to check active project operations.");
      }
      return Boolean(data && data.length > 0);
    },

    async findDeploymentByIdempotencyKey(userId, projectId, idempotencyKey) {
      const client = requireClient();
      const { data, error } = await client
        .from("deployments")
        .select("*, projects!inner(user_id)")
        .eq("project_id", projectId)
        .eq("idempotency_key", idempotencyKey)
        .eq("projects.user_id", userId)
        .maybeSingle();

      if (error) {
        if (isMissingColumnError(error)) return null;
        throw new Error("Failed to check idempotency key.");
      }
      return data ? mapDeployment(data as DbDeploymentRow) : null;
    },

    async createRedeployRow(input) {
      const client = requireClient();
      const { data: owned, error: ownerErr } = await client
        .from("projects")
        .select("id")
        .eq("id", input.projectId)
        .eq("user_id", input.userId)
        .maybeSingle();
      if (ownerErr || !owned) throw new Error("Project ownership verification failed.");

      const { data, error } = await client
        .from("deployments")
        .insert({
          project_id: input.projectId,
          app_deployment_id: input.appDeploymentId,
          provider: "vercel",
          component_type: "frontend",
          provider_deployment_id: input.providerDeploymentId ? input.providerDeploymentId.slice(0, 200) : null,
          provider_resource_id: input.providerResourceId ? input.providerResourceId.slice(0, 200) : null,
          status: input.status ?? "queued",
          live_url: safeHttpUrl(input.liveUrl),
          trigger_type: "redeploy",
          source_deployment_id: input.sourceDeploymentId,
          vercel_project_id: input.vercelProjectId ? input.vercelProjectId.slice(0, 200) : null,
          team_id: input.teamId ? input.teamId.slice(0, 200) : null,
          idempotency_key: input.idempotencyKey ? input.idempotencyKey.slice(0, 128) : null,
        })
        .select("*")
        .single();

      if (error || !data) {
        if (error?.code === "23505" && input.idempotencyKey) {
          const existing = await this.findDeploymentByIdempotencyKey?.(
            input.userId,
            input.projectId,
            input.idempotencyKey,
          );
          if (existing) return existing;
        }
        if (isMissingColumnError(error)) {
          throw new Error("Database migration 003 is required to save redeployment history.");
        }
        throw new Error("Failed to save redeployment record.");
      }
      return mapDeployment(data as DbDeploymentRow);
    },

    async updateDeploymentById(userId, deploymentId, patch) {
      const client = requireClient();
      const { data: existing, error: fetchErr } = await client
        .from("deployments")
        .select("*, projects!inner(user_id)")
        .eq("id", deploymentId)
        .eq("projects.user_id", userId)
        .maybeSingle();

      if (fetchErr) throw new Error("Failed to read deployment record.");
      if (!existing) return null;

      const current = mapDeployment(existing as DbDeploymentRow);
      const nextStatus = patch.status ?? current.status;
      const allowStatusChange = canTransitionStatus(current.status, nextStatus);
      const payload: Record<string, unknown> = {};

      if (allowStatusChange && nextStatus !== current.status) {
        payload.status = nextStatus;
        if (isTerminalStatus(nextStatus) && !current.completedAt) {
          payload.completed_at = patch.completedAt ?? new Date().toISOString();
        }
      }
      if (patch.providerDeploymentId !== undefined && patch.providerDeploymentId !== current.providerDeploymentId) {
        payload.provider_deployment_id = patch.providerDeploymentId ? patch.providerDeploymentId.slice(0, 200) : null;
      }
      if (patch.providerResourceId !== undefined && patch.providerResourceId !== current.providerResourceId) {
        payload.provider_resource_id = patch.providerResourceId ? patch.providerResourceId.slice(0, 200) : null;
      }
      if (patch.vercelProjectId !== undefined && patch.vercelProjectId !== current.vercelProjectId) {
        payload.vercel_project_id = patch.vercelProjectId ? patch.vercelProjectId.slice(0, 200) : null;
      }
      if (patch.teamId !== undefined && patch.teamId !== current.teamId) {
        payload.team_id = patch.teamId ? patch.teamId.slice(0, 200) : null;
      }
      if (patch.liveUrl !== undefined) {
        const sanitized = safeHttpUrl(patch.liveUrl);
        if (sanitized !== current.liveUrl) payload.live_url = sanitized;
      }
      if (patch.errorSummary !== undefined && (allowStatusChange || !isTerminalStatus(current.status))) {
        const sanitized = patch.errorSummary
          ? sanitizeErrorSummary(patch.errorSummary, patch.extraSecrets)
          : null;
        if (sanitized !== current.errorSummary) payload.error_summary = sanitized;
      }
      if (patch.providerDeletedAt !== undefined && patch.providerDeletedAt !== current.providerDeletedAt) {
        payload.provider_deleted_at = patch.providerDeletedAt;
      }
      if (patch.lastSyncedAt !== undefined && patch.lastSyncedAt !== current.lastSyncedAt) {
        payload.last_synced_at = patch.lastSyncedAt;
      }

      if (Object.keys(payload).length === 0) return current;

      const { data: updated, error: updateErr } = await client
        .from("deployments")
        .update(payload)
        .eq("id", current.id)
        .select("*")
        .single();

      if (updateErr || !updated) {
        if (isMissingColumnError(updateErr)) return current;
        throw new Error("Failed to update deployment record.");
      }
      return mapDeployment(updated as DbDeploymentRow);
    },

    async recordOperation(input) {
      const client = requireClient();
      const { data, error } = await client
        .from("deployment_operations")
        .insert({
          user_id: input.userId,
          project_id: input.projectId,
          provider: input.provider ?? "vercel",
          operation: input.operation,
          status: input.status,
          idempotency_key: input.idempotencyKey ? input.idempotencyKey.slice(0, 128) : null,
          detail: input.detail ? sanitizeErrorSummary(input.detail) : null,
          ...(input.status !== "started" ? { completed_at: new Date().toISOString() } : {}),
        })
        .select("*")
        .single();

      if (error) {
        if (isMissingTableError(error)) return null;
        return null;
      }
      return data ? mapOperation(data as DbOperationRow) : null;
    },

    async updateOperation(operationId, status, detail) {
      const client = requireClient();
      await client
        .from("deployment_operations")
        .update({
          status,
          detail: detail ? sanitizeErrorSummary(detail) : null,
          completed_at: new Date().toISOString(),
        })
        .eq("id", operationId)
        .then(() => undefined, () => undefined);
    },

    async listProjectOperations(userId, projectId, limit = 15) {
      const client = requireClient();
      const { data, error } = await client
        .from("deployment_operations")
        .select("*")
        .eq("user_id", userId)
        .eq("project_id", projectId)
        .order("created_at", { ascending: false })
        .limit(Math.min(50, Math.max(1, limit)));

      if (error) {
        if (isMissingTableError(error)) return [];
        throw new Error("Failed to read project operations.");
      }
      return ((data ?? []) as DbOperationRow[]).map(mapOperation);
    },
  };
}
