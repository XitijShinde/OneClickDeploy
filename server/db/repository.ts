import {
  aggregateProjectStatus,
  canTransitionStatus,
  isTerminalStatus,
  safeHttpUrl,
  sanitizeErrorSummary,
  type ComponentType,
  type DashboardProjectType,
  type NormalizedStatus,
  type Provider,
} from "./status.js";
import { getSupabaseAdminClient, isSupabaseAdminConfigured } from "./supabaseAdmin.js";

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

export type ListProjectsQuery = {
  search?: string;
  provider?: Provider;
  status?: NormalizedStatus;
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
  liveUrl?: string | null;
  errorSummary?: string | null;
  completedAt?: string | null;
  extraSecrets?: string[];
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
}

type DbProjectRow = {
  id: string;
  user_id: string;
  app_project_id: string;
  name: string;
  framework: string | null;
  project_type: DashboardProjectType;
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
  created_at: string;
  updated_at: string;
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function latestByComponent(deployments: ComponentDeploymentRecord[]) {
  const sorted = [...deployments].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
  const frontend = sorted.find((item) => item.componentType === "frontend") ?? null;
  const backend = sorted.find((item) => item.componentType === "backend") ?? null;
  const latestComponents = [frontend, backend].filter(
    (item): item is ComponentDeploymentRecord => item !== null,
  );
  const providers = Array.from(new Set(latestComponents.map((item) => item.provider)));
  const overallStatus = aggregateProjectStatus(latestComponents);
  const latestDeploymentAt = sorted[0]?.createdAt ?? null;
  return { frontend, backend, providers, overallStatus, latestDeploymentAt };
}

export function buildProjectListItems(
  projects: ProjectRecord[],
  deployments: ComponentDeploymentRecord[],
): ProjectListItem[] {
  const byProject = new Map<string, ComponentDeploymentRecord[]>();
  for (const dep of deployments) {
    const list = byProject.get(dep.projectId) ?? [];
    list.push(dep);
    byProject.set(dep.projectId, list);
  }

  return projects.map((project) => {
    const summary = latestByComponent(byProject.get(project.id) ?? []);
    return {
      ...project,
      overallStatus: summary.overallStatus,
      providers: summary.providers,
      latestDeploymentAt: summary.latestDeploymentAt,
      components: {
        frontend: summary.frontend,
        backend: summary.backend,
      },
    };
  });
}

export function filterAndPaginateProjects(
  items: ProjectListItem[],
  query: ListProjectsQuery,
): ListProjectsResult {
  const search = query.search?.trim().toLowerCase() ?? "";
  const pageSize = Math.min(50, Math.max(1, Math.floor(query.pageSize ?? 10)));
  const requestedPage = Math.max(1, Math.floor(query.page ?? 1));

  let filtered = items;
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
    filtered = filtered.filter((item) => item.overallStatus === query.status);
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

export function computeDashboardOverview(
  projects: ProjectRecord[],
  deployments: ComponentDeploymentRecord[],
): DashboardOverview {
  const nameByProject = new Map(projects.map((p) => [p.id, p.name]));
  const items = buildProjectListItems(projects, deployments);
  const latestComponents = items.flatMap((item) =>
    [item.components.frontend, item.components.backend].filter(
      (c): c is ComponentDeploymentRecord => c !== null,
    ),
  );

  const liveDeployments = latestComponents.filter((c) => c.status === "live").length;
  const inProgressDeployments = latestComponents.filter(
    (c) => c.status === "queued" || c.status === "building" || c.status === "deploying",
  ).length;
  const failedDeployments = latestComponents.filter(
    (c) => c.status === "failed" || c.status === "cancelled",
  ).length;
  const providersUsed = Array.from(new Set(deployments.map((d) => d.provider)));

  const recentDeployments: RecentDeploymentItem[] = [...deployments]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 8)
    .map((d) => ({
      id: d.id,
      projectId: d.projectId,
      projectName: nameByProject.get(d.projectId) ?? "Project",
      appDeploymentId: d.appDeploymentId,
      provider: d.provider,
      componentType: d.componentType,
      status: d.status,
      liveUrl: d.liveUrl,
      errorSummary: d.errorSummary,
      createdAt: d.createdAt,
      completedAt: d.completedAt,
    }));

  return {
    totalProjects: projects.length,
    liveDeployments,
    inProgressDeployments,
    failedDeployments,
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
    if (projects.length === 0) return { projects, deployments: [] as ComponentDeploymentRecord[] };

    const { data: depRows, error: depErr } = await client
      .from("deployments")
      .select("*")
      .in("project_id", projects.map((p) => p.id))
      .order("created_at", { ascending: false });

    if (depErr) throw new Error("Failed to read deployments.");
    return {
      projects,
      deployments: (depRows as DbDeploymentRow[]).map(mapDeployment),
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

      if (Object.keys(updatePayload).length === 0) return current;

      const { data: updated, error: updateErr } = await client
        .from("deployments")
        .update(updatePayload)
        .eq("id", current.id)
        .select("*")
        .single();

      if (updateErr || !updated) throw new Error("Failed to update deployment record.");
      return mapDeployment(updated as DbDeploymentRow);
    },

    async getOverview(userId) {
      const { projects, deployments } = await fetchUserData(userId);
      return computeDashboardOverview(projects, deployments);
    },

    async listProjects(userId, query) {
      const { projects, deployments } = await fetchUserData(userId);
      const items = buildProjectListItems(projects, deployments);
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

      const { data: depRows, error: depErr } = await client
        .from("deployments")
        .select("*")
        .eq("project_id", projectId)
        .order("created_at", { ascending: false });

      if (depErr) throw new Error("Failed to read project deployments.");
      const summary = latestByComponent((depRows as DbDeploymentRow[]).map(mapDeployment));
      return {
        project: mapProject(projectRow as DbProjectRow),
        overallStatus: summary.overallStatus,
        providers: summary.providers,
        components: { frontend: summary.frontend, backend: summary.backend },
        latestDeploymentAt: summary.latestDeploymentAt,
      };
    },

    async getProjectDeployments(userId, projectId, page = 1, pageSize = 10) {
      const client = requireClient();
      const { data: owned, error: ownerErr } = await client
        .from("projects")
        .select("id")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();
      if (ownerErr) throw new Error("Failed to verify project ownership.");
      if (!owned) return null;

      const safeSize = Math.min(50, Math.max(1, Math.floor(pageSize)));
      const safePage = Math.max(1, Math.floor(page));
      const from = (safePage - 1) * safeSize;
      const to = from + safeSize - 1;

      const { data: depRows, error: depErr, count } = await client
        .from("deployments")
        .select("*", { count: "exact" })
        .eq("project_id", projectId)
        .order("created_at", { ascending: false })
        .range(from, to);

      if (depErr) throw new Error("Failed to read deployment history.");
      const total = count ?? 0;
      const totalPages = Math.max(1, Math.ceil(total / safeSize));
      return {
        items: ((depRows ?? []) as DbDeploymentRow[]).map(mapDeployment),
        total,
        page: Math.min(safePage, totalPages),
        pageSize: safeSize,
        totalPages,
      };
    },
  };
}
