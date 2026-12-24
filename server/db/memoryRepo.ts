import crypto from "node:crypto";
import {
  buildProjectListItems,
  computeDashboardOverview,
  filterAndPaginateProjects,
  type ComponentDeploymentRecord,
  type DashboardRepository,
  type DeploymentOperationRecord,
  type ProjectOperation,
  type ProjectRecord,
} from "./repository.js";
import { canTransitionStatus, safeHttpUrl, sanitizeErrorSummary } from "./status.js";

/** The dashboard database, kept in memory. Used only by tests. */
export function createMemoryDashboardRepo(): DashboardRepository & {
  projects: ProjectRecord[];
  deployments: ComponentDeploymentRecord[];
  operations: DeploymentOperationRecord[];
} {
  const projects: ProjectRecord[] = [];
  const deployments: ComponentDeploymentRecord[] = [];
  const operations: DeploymentOperationRecord[] = [];

  return {
    projects,
    deployments,
    operations,
    isConfigured: () => true,
    async upsertProject(input) {
      const now = new Date().toISOString();
      const existing = projects.find((p) => p.userId === input.userId && p.appProjectId === input.appProjectId);
      if (existing) {
        Object.assign(existing, { name: input.name, framework: input.framework, projectType: input.projectType, updatedAt: now });
        return { ...existing };
      }
      const created: ProjectRecord = {
        id: crypto.randomUUID(),
        userId: input.userId,
        appProjectId: input.appProjectId,
        name: input.name,
        framework: input.framework,
        projectType: input.projectType,
        vercelProjectId: null,
        vercelProjectName: null,
        vercelTeamId: null,
        vercelHostingAccountId: null,
        archivedAt: null,
        providerDeletedAt: null,
        providerState: "unknown",
        lastSyncedAt: null,
        activeOperation: null,
        activeOperationStartedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      projects.push(created);
      return { ...created };
    },
    async createDeploymentRows(userId, projectId, appDeploymentId, components) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) throw new Error("Ownership check failed.");
      const out: ComponentDeploymentRecord[] = [];
      for (const c of components) {
        const now = new Date().toISOString();
        const row: ComponentDeploymentRecord = {
          id: crypto.randomUUID(),
          projectId,
          appDeploymentId,
          provider: c.provider,
          componentType: c.componentType,
          providerDeploymentId: null,
          providerResourceId: null,
          status: c.status ?? "queued",
          liveUrl: null,
          errorSummary: null,
          triggerType: "upload",
          sourceDeploymentId: null,
          vercelProjectId: null,
          teamId: null,
          providerDeletedAt: null,
          lastSyncedAt: null,
          idempotencyKey: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        };
        deployments.push(row);
        out.push({ ...row });
      }
      return out;
    },
    async updateComponentDeployment(userId, appDeploymentId, provider, componentType, patch) {
      const dep = deployments.find((d) => {
        const p = projects.find((proj) => proj.id === d.projectId);
        return p?.userId === userId && d.appDeploymentId === appDeploymentId && d.provider === provider && d.componentType === componentType;
      });
      if (!dep) return null;
      Object.assign(dep, patch);
      return { ...dep };
    },
    async getOverview(userId) {
      const own = projects.filter((p) => p.userId === userId);
      const ids = new Set(own.map((p) => p.id));
      const ownOps = operations.filter((o) => o.userId === userId);
      return computeDashboardOverview(own, deployments.filter((d) => ids.has(d.projectId)), ownOps);
    },
    async listProjects(userId, query) {
      const own = projects.filter((p) => p.userId === userId);
      const ids = new Set(own.map((p) => p.id));
      const ownOps = operations.filter((o) => o.userId === userId);
      return filterAndPaginateProjects(buildProjectListItems(own, deployments.filter((d) => ids.has(d.projectId)), ownOps), query);
    },
    async getProjectDetails(userId, projectId) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return null;
      const ownOps = operations.filter((o) => o.userId === userId && o.projectId === projectId);
      const item = buildProjectListItems([project], deployments.filter((d) => d.projectId === projectId), ownOps)[0];
      return {
        project: { ...project },
        overallStatus: item.overallStatus,
        effectiveStatus: item.effectiveStatus,
        isDeleted: item.isDeleted,
        isPartiallyDeleted: item.isPartiallyDeleted,
        deletionOrigin: item.deletionOrigin,
        providers: item.providers,
        components: item.components,
        latestDeploymentAt: item.latestDeploymentAt,
      };
    },
    async getProjectDeployments(userId, projectId, page = 1, pageSize = 10) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return null;
      const sorted = deployments.filter((d) => d.projectId === projectId).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      return { items: sorted.slice((page - 1) * pageSize, page * pageSize), total: sorted.length, page, pageSize, totalPages: Math.max(1, Math.ceil(sorted.length / pageSize)) };
    },
    async getProjectWithDeployments(userId, projectId) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return null;
      return { project: { ...project }, deployments: deployments.filter((d) => d.projectId === projectId).map((d) => ({ ...d })) };
    },
    async listUserProjectsForSync(userId) {
      return projects
        .filter((p) => p.userId === userId && p.providerState !== "deleted")
        .filter((p) => deployments.some((d) => d.projectId === p.id && d.provider === "vercel"))
        .map((project) => ({ project: { ...project }, deployments: deployments.filter((d) => d.projectId === project.id).map((d) => ({ ...d })) }));
    },
    async listInProgressVercelDeployments(olderThanIso) {
      return deployments
        .filter((d) => d.provider === "vercel" && ["queued", "building", "deploying"].includes(d.status) && d.createdAt < olderThanIso && Boolean(d.providerDeploymentId))
        .map((d) => {
          const project = projects.find((p) => p.id === d.projectId)!;
          return { userId: project.userId, project: { ...project }, deployment: { ...d } };
        });
    },
    async updateProjectMetadata(userId, projectId, patch) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return null;
      Object.assign(project, patch, { updatedAt: new Date().toISOString() });
      return { ...project };
    },
    async tryAcquireOperationLock(userId, projectId, operation: ProjectOperation, staleMs = 15 * 60_000) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return false;
      const started = project.activeOperationStartedAt ? Date.parse(project.activeOperationStartedAt) : 0;
      if (project.activeOperation && Date.now() - started < staleMs) return false;
      project.activeOperation = operation;
      project.activeOperationStartedAt = new Date().toISOString();
      return true;
    },
    async releaseOperationLock(userId, projectId, operation: ProjectOperation) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (project && project.activeOperation === operation) {
        project.activeOperation = null;
        project.activeOperationStartedAt = null;
      }
    },
    async findDeploymentByIdempotencyKey(userId, projectId, key) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return null;
      const found = deployments.find((d) => d.projectId === projectId && d.idempotencyKey === key);
      return found ? { ...found } : null;
    },
    async createRedeployRow(input) {
      const now = new Date().toISOString();
      const row: ComponentDeploymentRecord = {
        id: crypto.randomUUID(),
        projectId: input.projectId,
        appDeploymentId: input.appDeploymentId,
        provider: "vercel",
        componentType: "frontend",
        providerDeploymentId: input.providerDeploymentId,
        providerResourceId: input.providerResourceId,
        status: input.status ?? "queued",
        liveUrl: safeHttpUrl(input.liveUrl),
        errorSummary: null,
        triggerType: "redeploy",
        sourceDeploymentId: input.sourceDeploymentId,
        vercelProjectId: input.vercelProjectId,
        teamId: input.teamId,
        providerDeletedAt: null,
        lastSyncedAt: null,
        idempotencyKey: input.idempotencyKey ?? null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      deployments.push(row);
      return { ...row };
    },
    async updateDeploymentById(userId, deploymentId, patch) {
      const dep = deployments.find((d) => {
        const p = projects.find((proj) => proj.id === d.projectId);
        return p?.userId === userId && d.id === deploymentId;
      });
      if (!dep) return null;
      const nextStatus = patch.status ?? dep.status;
      if (canTransitionStatus(dep.status, nextStatus)) {
        dep.status = nextStatus;
        if (patch.completedAt !== undefined) dep.completedAt = patch.completedAt;
      }
      if (patch.providerDeploymentId !== undefined) dep.providerDeploymentId = patch.providerDeploymentId;
      if (patch.providerResourceId !== undefined) dep.providerResourceId = patch.providerResourceId;
      if (patch.vercelProjectId !== undefined) dep.vercelProjectId = patch.vercelProjectId;
      if (patch.teamId !== undefined) dep.teamId = patch.teamId;
      if (patch.liveUrl !== undefined) dep.liveUrl = safeHttpUrl(patch.liveUrl);
      if (patch.errorSummary !== undefined && canTransitionStatus(dep.status, nextStatus)) {
        dep.errorSummary = patch.errorSummary ? sanitizeErrorSummary(patch.errorSummary, patch.extraSecrets) : null;
      }
      if (patch.providerDeletedAt !== undefined) dep.providerDeletedAt = patch.providerDeletedAt;
      if (patch.lastSyncedAt !== undefined) dep.lastSyncedAt = patch.lastSyncedAt;
      dep.updatedAt = new Date().toISOString();
      return { ...dep };
    },
    async recordOperation(input) {
      const op: DeploymentOperationRecord = {
        id: crypto.randomUUID(),
        userId: input.userId,
        projectId: input.projectId,
        provider: input.provider ?? "vercel",
        operation: input.operation,
        status: input.status,
        detail: input.detail ? sanitizeErrorSummary(input.detail) : null,
        createdAt: new Date().toISOString(),
        completedAt: input.status === "started" ? null : new Date().toISOString(),
      };
      operations.push(op);
      return { ...op };
    },
    async updateOperation(operationId, status, detail) {
      const found = operations.find((o) => o.id === operationId);
      if (found) {
        found.status = status;
        found.detail = detail ? sanitizeErrorSummary(detail) : null;
        found.completedAt = new Date().toISOString();
      }
    },
    async listProjectOperations(userId, projectId, limit = 15) {
      return operations.filter((o) => o.userId === userId && o.projectId === projectId).slice(-limit).reverse();
    },
  };
}
