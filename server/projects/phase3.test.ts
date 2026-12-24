import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import session from "express-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RESEND_COOLDOWN_SEC,
  canRequestOtp,
  friendlyAuthError,
  nextOtpCooldown,
  parseRetryAfterSeconds,
  tickCooldown,
} from "../../client/src/lib/authErrors.js";
import type { AiProvider } from "../analyzer/ai/index.js";
import type { AuthUser } from "../auth/supabase.js";
import { createDashboardRouter } from "../dashboard/routes.js";
import type {
  HostingAccountStatus,
  HostingAccountsRepository,
  HostingProvider,
  SafeHostingAccount,
} from "../db/hostingAccounts.js";
import { createMemoryOAuthNonceStore } from "../db/oauthNonces.js";
import {
  buildProjectListItems,
  computeDashboardOverview,
  filterAndPaginateProjects,
  type ComponentDeploymentRecord,
  type DashboardRepository,
  type DeploymentOperationRecord,
  type ProjectOperation,
  type ProjectRecord,
} from "../db/repository.js";
import {
  aggregateEffectiveProjectStatus,
  canTransitionStatus,
  inferDeletionOrigin,
  isProjectFullyDeleted,
  isProjectPartiallyDeleted,
  safeHttpUrl,
  sanitizeErrorSummary,
} from "../db/status.js";
import { decryptString, encryptString, parseEncryptionKey } from "../deploy/crypto.js";
import type { FetchLike } from "../deploy/github.js";
import { createIntegrationRouter, type IntegrationConfig } from "../deploy/integration.js";
import { diagnoseFailure } from "../deploy/logs/diagnose.js";
import { createDeploymentStore } from "../deploy/records.js";
import { EncryptedTokenStore } from "../deploy/tokenStore.js";
import { deleteProject, getProject, redeployDeployment } from "../deploy/vercel.js";
import { createProjectManager } from "./manager.js";
import { createProjectsRouter } from "./routes.js";

const ALICE: AuthUser = { id: "usr-alice", email: "alice@example.com", name: "Alice", avatarUrl: null, providers: ["google"] };
const BOB: AuthUser = { id: "usr-bob", email: "bob@example.com", name: "Bob", avatarUrl: null, providers: ["email"] };
const verifyToken = async (token: string): Promise<AuthUser | null> => {
  if (token === "alice") return ALICE;
  if (token === "bob") return BOB;
  return null;
};

const encKey = parseEncryptionKey(crypto.randomBytes(32).toString("hex"));
const testConfig: IntegrationConfig = {
  clientId: "oac_test",
  clientSecret: "sec_test",
  slug: "oneclickdeploy",
  appUrl: "http://localhost:5173",
  cookieSecret: "cookie_secret",
  isProduction: false,
  allowPastedToken: false,
};

type MemoryHostingRow = SafeHostingAccount & {
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
};

function createMemoryHostingRepo(): HostingAccountsRepository & { rows: MemoryHostingRow[] } {
  const rows: MemoryHostingRow[] = [];
  const locks = new Map<string, Promise<unknown>>();
  const toSafe = (row: MemoryHostingRow): SafeHostingAccount => {
    const { encryptedAccessToken: _a, encryptedRefreshToken: _r, ...safe } = row;
    return { ...safe };
  };

  return {
    rows,
    isConfigured: () => true,
    async upsertConnectedAccount(input) {
      const now = new Date().toISOString();
      const existing = rows.find((r) => r.userId === input.userId && r.provider === input.provider);
      const encA = encryptString(input.accessToken, encKey);
      const encR = input.refreshToken ? encryptString(input.refreshToken, encKey) : null;
      if (existing) {
        Object.assign(existing, {
          providerAccountId: input.providerAccountId,
          accountName: input.accountName,
          installationId: input.installationId,
          teamId: input.teamId,
          isTeam: input.isTeam,
          encryptedAccessToken: encA,
          encryptedRefreshToken: encR,
          tokenExpiresAt: input.tokenExpiresAt !== null ? new Date(input.tokenExpiresAt).toISOString() : null,
          status: "connected" as HostingAccountStatus,
          lastError: null,
          connectedAt: now,
          disconnectedAt: null,
          updatedAt: now,
        });
        return toSafe(existing);
      }
      const created: MemoryHostingRow = {
        id: crypto.randomUUID(),
        userId: input.userId,
        provider: input.provider,
        providerAccountId: input.providerAccountId,
        accountName: input.accountName,
        installationId: input.installationId,
        teamId: input.teamId,
        isTeam: input.isTeam,
        encryptedAccessToken: encA,
        encryptedRefreshToken: encR,
        tokenExpiresAt: input.tokenExpiresAt !== null ? new Date(input.tokenExpiresAt).toISOString() : null,
        status: "connected",
        lastError: null,
        connectedAt: now,
        disconnectedAt: null,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(created);
      return toSafe(created);
    },
    async listSafeAccounts(userId) {
      return rows.filter((r) => r.userId === userId).map(toSafe);
    },
    async getSafeAccount(userId, provider) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      return found ? toSafe(found) : null;
    },
    async getDecryptedCredentials(userId, provider) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (!found || found.status !== "connected" || !found.encryptedAccessToken) return null;
      return {
        account: toSafe(found),
        accessToken: decryptString(found.encryptedAccessToken, encKey),
        refreshToken: found.encryptedRefreshToken ? decryptString(found.encryptedRefreshToken, encKey) : null,
      };
    },
    async updateTokens(userId, provider, tokens) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (!found) return null;
      found.encryptedAccessToken = encryptString(tokens.accessToken, encKey);
      found.tokenExpiresAt = tokens.tokenExpiresAt !== null ? new Date(tokens.tokenExpiresAt).toISOString() : null;
      found.status = "connected";
      found.lastError = null;
      return toSafe(found);
    },
    async markStatus(userId, provider, status, lastError = null) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (!found) return null;
      found.status = status;
      found.lastError = lastError;
      if (status === "disconnected" || status === "invalid") {
        found.encryptedAccessToken = null;
        found.encryptedRefreshToken = null;
        found.tokenExpiresAt = null;
      }
      if (status === "disconnected") found.disconnectedAt = new Date().toISOString();
      return toSafe(found);
    },
    async touchLastUsed(userId, provider: HostingProvider) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (found) found.lastUsedAt = new Date().toISOString();
    },
    async disconnectAccount(userId, provider) {
      return this.markStatus(userId, provider, "disconnected", null);
    },
    async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(key) ?? Promise.resolve();
      const next = prev.then(() => fn(), () => fn());
      locks.set(key, next);
      try {
        return await next;
      } finally {
        if (locks.get(key) === next) locks.delete(key);
      }
    },
  };
}

function createMemoryDashboardRepo(): DashboardRepository & {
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

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function startTestApp(fetchImpl: FetchLike) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-phase3-"));
  tempDirs.push(dataDir);
  const repo = createMemoryDashboardRepo();
  const hostingRepo = createMemoryHostingRepo();
  const store = createDeploymentStore(dataDir);
  const app = express();
  const projectsApi = createProjectsRouter({
    repo,
    hostingRepo,
    store,
    auth: { verifyToken },
    getIntegrationConfig: () => testConfig,
    fetchImpl,
    pollMs: 5,
    redeployTimeoutMs: 5_000,
  });
  app.use("/api", createDashboardRouter({ repo, auth: { verifyToken } }));
  app.use("/api", projectsApi.router);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { baseUrl, repo, hostingRepo, store, manager: projectsApi.manager };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 3 SQL migration 003_phase3_deployment_management.sql", () => {
  it("is non-destructive, transactional, enables RLS, and blocks direct browser writes", () => {
    const sqlPath = path.resolve(import.meta.dirname, "../../supabase/migrations/003_phase3_deployment_management.sql");
    const sql = fs.readFileSync(sqlPath, "utf8").toLowerCase();

    expect(sql).toContain("begin;");
    expect(sql).toContain("commit;");
    expect(sql).toContain("alter table public.oauth_nonces enable row level security;");
    expect(sql).toContain("revoke all on table public.oauth_nonces from public, anon, authenticated;");
    expect(sql).toContain("alter table public.deployment_operations enable row level security;");
    expect(sql).toContain("grant select on table public.deployment_operations to authenticated;");
    expect(sql).not.toMatch(/grant\s+(all|insert|update|delete)[^;]*\bto\s+(anon|authenticated|public)\b/);
    expect(sql).not.toContain("drop table");
    expect(sql).not.toContain("truncate ");
    // Never blindly copies legacy project slug into stable prj_... ID column.
    expect(sql).not.toMatch(/set\s+vercel_project_id\s*=\s*provider_resource_id/);
  });
});

describe("OAuth replay protection", () => {
  it("allows each nonce exactly once even under concurrent consumption", async () => {
    const nonceStore = createMemoryOAuthNonceStore();
    const results = await Promise.all([
      nonceStore.consume({ nonce: "nonce_unique_123456789", userId: ALICE.id, provider: "vercel", expiresAtMs: Date.now() + 60_000 }),
      nonceStore.consume({ nonce: "nonce_unique_123456789", userId: ALICE.id, provider: "vercel", expiresAtMs: Date.now() + 60_000 }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((r) => !r)).toHaveLength(1);
  });
});

describe("Phase 3B Vercel redeployment", () => {
  it("redeploys cleanly, preserves history, deduplicates idempotency keys, and blocks cross-user/Render/archived", async () => {
    let redeployCalls = 0;
    const { baseUrl, repo, hostingRepo, manager } = await startTestApp(async (url, init) => {
      const target = String(url);
      if (target.includes("/v13/deployments/dpl_orig")) {
        return new Response(JSON.stringify({ id: "dpl_orig", projectId: "prj_123", name: "alpha-web", readyState: "READY", url: "alpha-web.vercel.app" }), { status: 200 });
      }
      if (target.includes("/v13/deployments") && init?.method === "POST") {
        redeployCalls += 1;
        const body = JSON.parse(String(init.body));
        expect(body.deploymentId).toBe("dpl_orig");
        expect(body.project).toBe("prj_123");
        return new Response(JSON.stringify({ id: "dpl_new_2", projectId: "prj_123", name: "alpha-web", readyState: "BUILDING", url: "alpha-web-2.vercel.app" }), { status: 200 });
      }
      if (target.includes("/v13/deployments/dpl_new_2")) {
        return new Response(JSON.stringify({ id: "dpl_new_2", projectId: "prj_123", name: "alpha-web", readyState: "READY", url: "alpha-web.vercel.app" }), { status: 200 });
      }
      if (target.includes("/events")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(null, { status: 200 });
    });

    const acc = await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice Vercel",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_alice_secret_token_1234",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "11111111-1111-1111-1111-111111111111",
      name: "alpha-web",
      framework: "React (Vite)",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, {
      vercelProjectId: "prj_123",
      vercelProjectName: "alpha-web",
      vercelHostingAccountId: acc.id,
      providerState: "active",
    });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-orig", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, {
      providerDeploymentId: "dpl_orig",
      providerResourceId: "alpha-web",
      vercelProjectId: "prj_123",
      liveUrl: "https://alpha-web.vercel.app",
    });

    // Cross-user attempt blocked with 404.
    const bobRes = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer bob", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(bobRes.status).toBe(404);

    // Trigger redeploy via manager so we can await background completion cleanly.
    const { result, done } = await manager.startVercelRedeploy(ALICE.id, proj.id, { idempotencyKey: "idem_key_123456" });
    expect(result.deduped).toBe(false);
    expect(result.providerDeploymentId).toBe("dpl_new_2");
    await done;

    // Repeating same idempotency key does NOT create another Vercel deployment.
    const dup = await manager.startVercelRedeploy(ALICE.id, proj.id, { idempotencyKey: "idem_key_123456" });
    expect(dup.result.deduped).toBe(true);
    expect(redeployCalls).toBe(1);

    // Both original and redeploy records are preserved!
    const history = repo.deployments.filter((d) => d.projectId === proj.id);
    expect(history).toHaveLength(2);
    const redeployRow = history.find((d) => d.triggerType === "redeploy")!;
    expect(redeployRow.sourceDeploymentId).toBe(orig.id);
    expect(redeployRow.status).toBe("live");
    expect(redeployRow.liveUrl).toBe("https://alpha-web.vercel.app/");
    expect(repo.operations.some((o) => o.operation === "redeploy" && o.status === "succeeded")).toBe(true);

    // Render-only project cannot be redeployed via Vercel endpoint.
    const renderProj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "22222222-2222-2222-2222-222222222222",
      name: "flask-api",
      framework: "Flask",
      projectType: "backend",
    });
    await repo.createDeploymentRows(ALICE.id, renderProj.id, "dep-r", [
      { provider: "render", componentType: "backend", status: "live" },
    ]);
    const renderRes = await fetch(`${baseUrl}/api/projects/${renderProj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(renderRes.status).toBe(400);
  });

  it("returns requiresReupload when source deployment is unavailable and redacts token on failures", async () => {
    const { baseUrl, repo, hostingRepo } = await startTestApp(async (url) => {
      if (String(url).includes("/v13/deployments/dpl_gone")) {
        return new Response(JSON.stringify({ error: { code: "deployment_not_found", message: "Not found" } }), { status: 404 });
      }
      return new Response(null, { status: 500 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_alice_secret_token_9999",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "33333333-3333-3333-3333-333333333333",
      name: "old-site",
      framework: "Static HTML",
      projectType: "frontend",
    });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-old", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_gone" });

    const res = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { requiresReupload?: boolean; error: string };
    expect(body.requiresReupload).toBe(true);
    expect(body.error).not.toContain("vcp_alice_secret_token_9999");
  });

  it("blocks redeploy on team mismatch and records failed redeploys honestly", async () => {
    const { baseUrl, repo, hostingRepo, manager } = await startTestApp(async (url, init) => {
      if (String(url).includes("/v13/deployments/dpl_src")) {
        return new Response(JSON.stringify({ id: "dpl_src", projectId: "prj_team", name: "team-app", readyState: "READY" }), { status: 200 });
      }
      if (String(url).includes("/v13/deployments") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "dpl_fail", projectId: "prj_team", name: "team-app", readyState: "BUILDING" }), { status: 200 });
      }
      if (String(url).includes("/v13/deployments/dpl_fail")) {
        return new Response(JSON.stringify({ id: "dpl_fail", projectId: "prj_team", name: "team-app", readyState: "ERROR", errorMessage: "Build crashed with vcp_fail_tok_123456" }), { status: 200 });
      }
      if (String(url).includes("/events")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Wrong Team",
      installationId: "icfg_2",
      teamId: "team_other",
      isTeam: true,
      accessToken: "vcp_fail_tok_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "44444444-4444-4444-4444-444444444444",
      name: "team-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelTeamId: "team_expected", vercelProjectId: "prj_team" });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-t1", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_src", teamId: "team_expected" });

    // Mismatched team blocked!
    const mismatchRes = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(mismatchRes.status).toBe(409);

    // Fix team match and verify failed redeploy sanitizes secrets & preserves original row.
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Expected Team",
      installationId: "icfg_2",
      teamId: "team_expected",
      isTeam: true,
      accessToken: "vcp_fail_tok_123456",
      tokenExpiresAt: null,
    });
    const { done } = await manager.startVercelRedeploy(ALICE.id, proj.id);
    await done;
    const failed = repo.deployments.find((d) => d.triggerType === "redeploy")!;
    expect(failed.status).toBe("failed");
    expect(failed.errorSummary).not.toContain("vcp_fail_tok_123456");
  });
});

describe("Phase 3C Rename, Archive, Restore, and Destructive Vercel Deletion", () => {
  it("renames, archives/restores without touching Vercel, enforces confirmName, protects Render, and handles delete failures", async () => {
    let deleteStatus = 500;
    const deletedUrls: string[] = [];
    const { baseUrl, repo, hostingRepo } = await startTestApp(async (url, init) => {
      if (init?.method === "DELETE") {
        deletedUrls.push(String(url));
        return deleteStatus === 204
          ? new Response(null, { status: 204 })
          : new Response(JSON.stringify({ error: { message: "Vercel down" } }), { status: deleteStatus });
      }
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_alice_del_token_1234",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "55555555-5555-5555-5555-555555555555",
      name: "shop-app",
      framework: "React / Express",
      projectType: "fullstack",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelProjectId: "prj_shop_99", vercelProjectName: "shop-app-abc123", providerState: "active" });
    await repo.createDeploymentRows(ALICE.id, proj.id, "dep-fs", [
      { provider: "vercel", componentType: "frontend", status: "live" },
      { provider: "render", componentType: "backend", status: "live" },
    ]);

    // Rename locally.
    const renameRes = await fetch(`${baseUrl}/api/projects/${proj.id}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "My Shop" }),
    });
    expect(renameRes.status).toBe(200);
    expect(deletedUrls).toHaveLength(0);

    // Archive hides from default dashboard and increments archivedProjects.
    const archRes = await fetch(`${baseUrl}/api/projects/${proj.id}/archive`, {
      method: "POST",
      headers: { Authorization: "Bearer alice" },
    });
    expect(archRes.status).toBe(200);
    const activeList = (await (await fetch(`${baseUrl}/api/dashboard/projects`, { headers: { Authorization: "Bearer alice" } })).json()) as { total: number };
    expect(activeList.total).toBe(0);
    const archList = (await (await fetch(`${baseUrl}/api/dashboard/projects?archived=only`, { headers: { Authorization: "Bearer alice" } })).json()) as { total: number };
    expect(archList.total).toBe(1);
    const overview = (await (await fetch(`${baseUrl}/api/dashboard/overview`, { headers: { Authorization: "Bearer alice" } })).json()) as { archivedProjects: number };
    expect(overview.archivedProjects).toBe(1);

    // Restore brings it back.
    await fetch(`${baseUrl}/api/projects/${proj.id}/restore`, { method: "POST", headers: { Authorization: "Bearer alice" } });
    expect((await (await fetch(`${baseUrl}/api/dashboard/projects`, { headers: { Authorization: "Bearer alice" } })).json()).total).toBe(1);

    // Delete requires exact confirmName & blocks cross-user.
    expect(
      (await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
        method: "DELETE",
        headers: { Authorization: "Bearer bob", "Content-Type": "application/json" },
        body: JSON.stringify({ confirmName: "My Shop" }),
      })).status,
    ).toBe(404);
    expect(
      (await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
        method: "DELETE",
        headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
        body: JSON.stringify({ confirmName: "wrong name" }),
      })).status,
    ).toBe(400);

    // Failed Vercel deletion must NOT mark project deleted locally!
    const failDel = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "My Shop" }),
    });
    expect(failDel.status).toBe(502);
    expect(repo.projects.find((p) => p.id === proj.id)?.providerState).toBe("active");

    // Concurrent lock prevents deleting while redeploy lock is held.
    await repo.tryAcquireOperationLock!(ALICE.id, proj.id, "redeploy");
    const lockedRes = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "My Shop" }),
    });
    expect(lockedRes.status).toBe(409);
    await repo.releaseOperationLock!(ALICE.id, proj.id, "redeploy");

    // Successful deletion uses stable prj_... ID, preserves history, never deletes Render.
    deleteStatus = 204;
    const okDel = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "My Shop" }),
    });
    expect(okDel.status).toBe(200);
    expect(deletedUrls.at(-1)).toContain("/v9/projects/prj_shop_99");
    expect(repo.projects.find((p) => p.id === proj.id)?.providerState).toBe("deleted");
    // Render deployment row untouched!
    expect(repo.deployments.find((d) => d.provider === "render")?.providerDeletedAt).toBeNull();
    // Vercel history preserved with providerDeletedAt stamped!
    const vercelRow = repo.deployments.find((d) => d.provider === "vercel")!;
    expect(vercelRow.providerDeletedAt).toBeTruthy();

    // Repeat delete is idempotent!
    const repeatDel = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "My Shop" }),
    });
    expect(repeatDel.status).toBe(200);
    expect((await repeatDel.json()).alreadyDeleted).toBe(true);
  });
});

describe("Phase 3D Status synchronization & interrupted deployment recovery", () => {
  it("detects externally deleted projects, avoids false deletes on network/429/401, preserves terminal states, and recovers stuck deploys", async () => {
    let mode: "deleted" | "network" | "rate_limit" | "auth" | "recover" = "network";
    const { repo, hostingRepo, manager } = await startTestApp(async (url) => {
      const target = String(url);
      if (mode === "network") throw new Error("ECONNRESET");
      if (mode === "rate_limit") {
        return new Response(JSON.stringify({ error: { code: "rate_limited", message: "Slow down" } }), {
          status: 429,
          headers: { "Retry-After": "12" },
        });
      }
      if (mode === "auth") {
        return new Response(JSON.stringify({ error: { code: "unauthorized", message: "Revoked" } }), { status: 401 });
      }
      if (mode === "deleted") {
        return new Response(JSON.stringify({ error: { code: "project_not_found", message: "Not found" } }), { status: 404 });
      }
      if (target.includes("/v9/projects/")) {
        return new Response(JSON.stringify({ id: "prj_sync_1", name: "sync-app" }), { status: 200 });
      }
      if (target.includes("/v13/deployments/dpl_stuck")) {
        return new Response(JSON.stringify({ id: "dpl_stuck", projectId: "prj_sync_1", readyState: "READY", url: "sync-app.vercel.app" }), { status: 200 });
      }
      if (target.includes("/v13/deployments/dpl_live")) {
        // Stale BUILDING response must NOT overwrite already-live terminal state!
        return new Response(JSON.stringify({ id: "dpl_live", projectId: "prj_sync_1", readyState: "BUILDING" }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_sync_token_1234",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "66666666-6666-6666-6666-666666666666",
      name: "sync-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelProjectId: "prj_sync_1", providerState: "active" });
    const [stuckDep] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-stuck", [
      { provider: "vercel", componentType: "frontend", status: "building" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, stuckDep.id, { providerDeploymentId: "dpl_stuck" });
    // Backdate stuck deployment so startup recovery picks it up.
    repo.deployments.find((d) => d.id === stuckDep.id)!.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();

    // Network error does NOT mark deleted.
    const netRes = await manager.syncProjectStatus(ALICE.id, proj.id);
    expect(netRes.outcome).toBe("transient_error");
    expect(repo.projects[0].providerState).toBe("active");

    // 429 rate limit does NOT mark deleted and sets retryAfterSec.
    mode = "rate_limit";
    const rlRes = await manager.syncProjectStatus(ALICE.id, proj.id);
    expect(rlRes.outcome).toBe("rate_limited");
    expect(rlRes.retryAfterSec).toBe(12);
    expect(repo.projects[0].providerState).toBe("active");

    // Test direct startup recovery on a fresh manager (no active 429 backoff).
    const fresh = await startTestApp(async (url) => {
      const target = String(url);
      if (target.includes("/v9/projects/")) return new Response(JSON.stringify({ id: "prj_rec", name: "rec-app" }), { status: 200 });
      if (target.includes("/v13/deployments/dpl_stuck")) return new Response(JSON.stringify({ id: "dpl_stuck", projectId: "prj_rec", readyState: "READY", url: "rec.vercel.app" }), { status: 200 });
      if (target.includes("/v13/deployments/dpl_live")) return new Response(JSON.stringify({ id: "dpl_live", projectId: "prj_rec", readyState: "BUILDING" }), { status: 200 });
      return new Response(null, { status: 200 });
    });
    await fresh.hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_rec_token_1234",
      tokenExpiresAt: null,
    });
    const recProj = await fresh.repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "77777777-7777-7777-7777-777777777777",
      name: "rec-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await fresh.repo.updateProjectMetadata!(ALICE.id, recProj.id, { vercelProjectId: "prj_rec", providerState: "active" });
    const [rStuck] = await fresh.repo.createDeploymentRows(ALICE.id, recProj.id, "dep-r1", [{ provider: "vercel", componentType: "frontend", status: "building" }]);
    const [rLive] = await fresh.repo.createDeploymentRows(ALICE.id, recProj.id, "dep-r2", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    await fresh.repo.updateDeploymentById!(ALICE.id, rStuck.id, { providerDeploymentId: "dpl_stuck" });
    await fresh.repo.updateDeploymentById!(ALICE.id, rLive.id, { providerDeploymentId: "dpl_live" });
    fresh.repo.deployments.find((d) => d.id === rStuck.id)!.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();

    const recovered = await fresh.manager.recoverInterruptedDeployments();
    expect(recovered).toBe(1);
    expect(fresh.repo.deployments.find((d) => d.id === rStuck.id)?.status).toBe("live");
    expect(fresh.repo.deployments.find((d) => d.id === rLive.id)?.status).toBe("live");

    // 401 marks hosting account invalid (NOT project deleted).
    const authTest = await startTestApp(async () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "Revoked" } }), { status: 401 }));
    await authTest.hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_bad_token_1234",
      tokenExpiresAt: null,
    });
    const authProj = await authTest.repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "88888888-8888-8888-8888-888888888888",
      name: "auth-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await authTest.repo.updateProjectMetadata!(ALICE.id, authProj.id, { vercelProjectId: "prj_auth", providerState: "active" });
    await authTest.repo.createDeploymentRows(ALICE.id, authProj.id, "dep-a", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    const authRes = await authTest.manager.syncProjectStatus(ALICE.id, authProj.id);
    expect(authRes.outcome).toBe("reconnect_required");
    expect(authTest.repo.projects[0].providerState).toBe("active");
    expect(authTest.hostingRepo.rows[0].status).toBe("invalid");

    // Externally deleted project (404) sets providerState = deleted while preserving history.
    const delTest = await startTestApp(async () => new Response(JSON.stringify({ error: { code: "project_not_found", message: "Gone" } }), { status: 404 }));
    await delTest.hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_ok_token_1234",
      tokenExpiresAt: null,
    });
    const delProj = await delTest.repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "99999999-9999-9999-9999-999999999999",
      name: "gone-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await delTest.repo.updateProjectMetadata!(ALICE.id, delProj.id, { vercelProjectId: "prj_gone", providerState: "active" });
    await delTest.repo.createDeploymentRows(ALICE.id, delProj.id, "dep-g", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    const delRes = await delTest.manager.syncProjectStatus(ALICE.id, delProj.id);
    expect(delRes.outcome).toBe("deleted");
    expect(delTest.repo.projects[0].providerState).toBe("deleted");
    expect(delTest.repo.deployments).toHaveLength(1);
  });
});

describe("Vercel REST API client helpers & OTP error handling", () => {
  it("parses Retry-After on 429, handles getProject/deleteProject 404 vs errors, and posts deploymentId on redeploy", async () => {
    const fake429: FetchLike = async () =>
      new Response(JSON.stringify({ error: { code: "rate_limited", message: "Too many" } }), {
        status: 429,
        headers: { "Retry-After": "42" },
      });
    await expect(redeployDeployment("tok", { deploymentId: "dpl_1", fetchImpl: fake429 })).rejects.toMatchObject({
      status: 429,
      retryAfterSec: 42,
    });

    const missing = await getProject("tok", "prj_missing", undefined, async () => new Response(null, { status: 404 }));
    expect(missing).toBeNull();
    await expect(
      getProject("tok", "prj_err", undefined, async () => new Response(null, { status: 500 })),
    ).rejects.toMatchObject({ status: 500 });

    const delAbsent = await deleteProject("tok", "prj_missing", undefined, async () => new Response(null, { status: 404 }));
    expect(delAbsent).toEqual({ deleted: true, alreadyAbsent: true });
    const delOk = await deleteProject("tok", "prj_ok", undefined, async () => new Response(null, { status: 204 }));
    expect(delOk).toEqual({ deleted: true, alreadyAbsent: false });
  });

  it("maps Supabase OTP rate-limit and authorization error codes with retry countdown", () => {
    expect(parseRetryAfterSeconds("For security purposes, you can only request this after 47 seconds.")).toBe(47);
    const emailLimit = friendlyAuthError("email rate limit exceeded", 429, "over_email_send_rate_limit");
    expect(emailLimit.message).toMatch(/email sending limit/i);
    expect(emailLimit.retryAfterSec).toBe(60);

    const securityLimit = friendlyAuthError(
      "For security purposes, you can only request this after 35 seconds.",
      429,
      "over_request_rate_limit",
    );
    expect(securityLimit.retryAfterSec).toBe(35);
    expect(securityLimit.message).toContain("35s");

    const unauth = friendlyAuthError("Email address not authorized", 400, "email_address_not_authorized");
    expect(unauth.message).toMatch(/smtp|not.*allowed/i);

    const expired = friendlyAuthError("Token has expired", 403, "otp_expired");
    expect(expired.message).toMatch(/expired/i);

    const invalid = friendlyAuthError("Invalid token", 400, "invalid_credentials");
    expect(invalid.message).toMatch(/incorrect/i);
  });
});

describe("Deleted project effective status, statistics, filters, and deletion origin", () => {
  it("matches exact stats (1 active, 1 live, 0 failed, 0 archived, 1 deleted) and keeps deleted projects out of active view", async () => {
    const { baseUrl, repo, hostingRepo } = await startTestApp(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_alice_stats_token_1234",
      tokenExpiresAt: null,
    });

    // Project 1: active live Vercel project.
    const liveProj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      name: "live-app",
      framework: "React (Vite)",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, liveProj.id, {
      vercelProjectId: "prj_live_1",
      providerState: "active",
    });
    await repo.createDeploymentRows(ALICE.id, liveProj.id, "dep-live", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);

    // Project 2: phase3-delete-test (was live, then deleted through OneClick Deploy).
    const delProj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      name: "phase3-delete-test",
      framework: "Static HTML",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, delProj.id, {
      vercelProjectId: "prj_del_1",
      providerState: "active",
    });
    const [delDep] = await repo.createDeploymentRows(ALICE.id, delProj.id, "dep-del", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, delDep.id, {
      providerDeploymentId: "dpl_del_1",
      liveUrl: "https://phase3-delete-test.vercel.app",
    });

    const delRes = await fetch(`${baseUrl}/api/projects/${delProj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "phase3-delete-test" }),
    });
    expect(delRes.status).toBe(200);

    // Original historical status in DB must remain "live" (never rewritten to "failed").
    expect(repo.deployments.find((d) => d.id === delDep.id)?.status).toBe("live");
    expect(repo.deployments.find((d) => d.id === delDep.id)?.providerDeploymentId).toBe("dpl_del_1");

    // Overview stats match exact live-test expectation.
    const overview = (await (
      await fetch(`${baseUrl}/api/dashboard/overview`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as {
      totalProjects: number;
      liveDeployments: number;
      inProgressDeployments: number;
      failedDeployments: number;
      archivedProjects: number;
      deletedProjects: number;
      recentDeployments: Array<{ projectName: string; status: string; effectiveStatus: string; historicalOutcome: string | null; deletionOrigin: string | null }>;
    };

    expect(overview.totalProjects).toBe(1);
    expect(overview.liveDeployments).toBe(1);
    expect(overview.inProgressDeployments).toBe(0);
    expect(overview.failedDeployments).toBe(0);
    expect(overview.archivedProjects).toBe(0);
    expect(overview.deletedProjects).toBe(1);

    const recentDeleted = overview.recentDeployments.find((r) => r.projectName === "phase3-delete-test")!;
    expect(recentDeleted.status).toBe("live");
    expect(recentDeleted.effectiveStatus).toBe("deleted");
    expect(recentDeleted.historicalOutcome).toBe("previously_live");
    expect(recentDeleted.deletionOrigin).toBe("oneclick");

    // Lifecycle filters: active excludes deleted; deleted includes it; all includes both.
    const active = (await (
      await fetch(`${baseUrl}/api/dashboard/projects?lifecycle=active`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { total: number; items: Array<{ name: string }> };
    expect(active.total).toBe(1);
    expect(active.items[0].name).toBe("live-app");

    const defaultList = (await (
      await fetch(`${baseUrl}/api/dashboard/projects`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { total: number };
    expect(defaultList.total).toBe(1);

    const deletedList = (await (
      await fetch(`${baseUrl}/api/dashboard/projects?lifecycle=deleted&search=phase3&provider=vercel&status=deleted`, {
        headers: { Authorization: "Bearer alice" },
      })
    ).json()) as { total: number; items: Array<{ name: string; effectiveStatus: string; isDeleted: boolean; deletionOrigin: string }> };
    expect(deletedList.total).toBe(1);
    expect(deletedList.items[0].name).toBe("phase3-delete-test");
    expect(deletedList.items[0].effectiveStatus).toBe("deleted");
    expect(deletedList.items[0].isDeleted).toBe(true);
    expect(deletedList.items[0].deletionOrigin).toBe("oneclick");

    const allList = (await (
      await fetch(`${baseUrl}/api/dashboard/projects?lifecycle=all`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { total: number };
    expect(allList.total).toBe(2);

    // Status=live filter never returns deleted projects.
    const liveStatusList = (await (
      await fetch(`${baseUrl}/api/dashboard/projects?lifecycle=all&status=live`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { total: number; items: Array<{ name: string }> };
    expect(liveStatusList.total).toBe(1);
    expect(liveStatusList.items[0].name).toBe("live-app");

    // Project details shows effectiveStatus=deleted & origin=oneclick.
    const details = (await (
      await fetch(`${baseUrl}/api/dashboard/projects/${delProj.id}`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { effectiveStatus: string; isDeleted: boolean; deletionOrigin: string; components: { frontend: { effectiveStatus: string; historicalOutcome: string; status: string } } };
    expect(details.effectiveStatus).toBe("deleted");
    expect(details.isDeleted).toBe(true);
    expect(details.deletionOrigin).toBe("oneclick");
    expect(details.components.frontend.status).toBe("live");
    expect(details.components.frontend.effectiveStatus).toBe("deleted");
    expect(details.components.frontend.historicalOutcome).toBe("previously_live");
  });

  it("handles archived-and-deleted without double-counting and handles partially deleted full-stack projects", () => {
    const now = new Date().toISOString();
    const archivedDeleted: ProjectRecord = {
      id: "p-arch-del",
      userId: ALICE.id,
      appProjectId: "10101010-1010-1010-1010-101010101010",
      name: "arch-and-del",
      framework: "Vite",
      projectType: "frontend",
      archivedAt: now,
      providerState: "deleted",
      providerDeletedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const archivedDeletedDep: ComponentDeploymentRecord = {
      id: "d-ad",
      projectId: archivedDeleted.id,
      appDeploymentId: "app-ad",
      provider: "vercel",
      componentType: "frontend",
      providerDeploymentId: "dpl_ad",
      providerResourceId: "arch-and-del",
      status: "live",
      liveUrl: "https://arch-and-del.vercel.app",
      errorSummary: null,
      providerDeletedAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };

    // Partially deleted full-stack project: Vercel deleted, Render still live.
    const fullstack: ProjectRecord = {
      id: "p-fs",
      userId: ALICE.id,
      appProjectId: "20202020-2020-2020-2020-202020202020",
      name: "fs-partial",
      framework: "React / Flask",
      projectType: "fullstack",
      archivedAt: null,
      providerState: "deleted",
      providerDeletedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const fsFrontend: ComponentDeploymentRecord = {
      id: "d-fs-fe",
      projectId: fullstack.id,
      appDeploymentId: "app-fs",
      provider: "vercel",
      componentType: "frontend",
      providerDeploymentId: "dpl_fs",
      providerResourceId: "fs-fe",
      status: "live",
      liveUrl: "https://fs-fe.vercel.app",
      errorSummary: null,
      providerDeletedAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };
    const fsBackend: ComponentDeploymentRecord = {
      id: "d-fs-be",
      projectId: fullstack.id,
      appDeploymentId: "app-fs",
      provider: "render",
      componentType: "backend",
      providerDeploymentId: "dep-rnd",
      providerResourceId: "srv-rnd",
      status: "live",
      liveUrl: "https://fs-be.onrender.com",
      errorSummary: null,
      providerDeletedAt: null,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };

    expect(isProjectFullyDeleted(archivedDeleted, [archivedDeletedDep])).toBe(true);
    expect(isProjectFullyDeleted(fullstack, [fsFrontend, fsBackend])).toBe(false);
    expect(isProjectPartiallyDeleted(fullstack, [fsFrontend, fsBackend])).toBe(true);
    expect(aggregateEffectiveProjectStatus(fullstack, [fsFrontend, fsBackend])).toBe("live");
    expect(aggregateEffectiveProjectStatus(archivedDeleted, [archivedDeletedDep])).toBe("deleted");

    const overview = computeDashboardOverview(
      [archivedDeleted, fullstack],
      [archivedDeletedDep, fsFrontend, fsBackend],
    );
    // Archived-and-deleted is counted ONLY in deletedProjects (not double-counted in archivedProjects).
    expect(overview.deletedProjects).toBe(1);
    expect(overview.archivedProjects).toBe(0);
    // Surviving Render backend keeps full-stack project active & live (only 1 live component counted).
    expect(overview.totalProjects).toBe(1);
    expect(overview.liveDeployments).toBe(1);
    expect(overview.failedDeployments).toBe(0);

    // Archived filter still finds the archived-and-deleted project for history.
    const items = buildProjectListItems([archivedDeleted, fullstack], [archivedDeletedDep, fsFrontend, fsBackend]);
    expect(filterAndPaginateProjects(items, { lifecycle: "archived" }).items.map((p) => p.name)).toEqual(["arch-and-del"]);
    expect(filterAndPaginateProjects(items, { lifecycle: "deleted" }).items.map((p) => p.name)).toEqual(["arch-and-del"]);
    expect(filterAndPaginateProjects(items, { lifecycle: "active" }).items.map((p) => p.name)).toEqual(["fs-partial"]);

    // Render backend component is NOT marked deleted on the partially deleted full-stack project!
    const fsItem = items.find((i) => i.id === fullstack.id)!;
    expect(fsItem.components.frontend?.effectiveStatus).toBe("deleted");
    expect(fsItem.components.backend?.effectiveStatus).toBe("live");
    expect(fsItem.isPartiallyDeleted).toBe(true);

    // Deletion origin classification.
    expect(inferDeletionOrigin([{ operation: "delete_provider", status: "succeeded", detail: "Deleted hosted project on Vercel; history preserved." }])).toBe("oneclick");
    expect(inferDeletionOrigin([{ operation: "sync", status: "succeeded", detail: "Detected that the project was removed on Vercel." }])).toBe("external");
    expect(inferDeletionOrigin([{ operation: "delete_provider", status: "succeeded", detail: "Vercel confirmed the project was already absent." }])).toBe("external");
    expect(inferDeletionOrigin([])).toBe("unknown");
  });

  it("does not turn temporary provider errors into deleted status or reduce live counts", async () => {
    const { baseUrl, repo, hostingRepo, manager } = await startTestApp(async () => {
      throw new Error("ETIMEDOUT");
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_v1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_tmp_err_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
      name: "healthy-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelProjectId: "prj_healthy", providerState: "active" });
    await repo.createDeploymentRows(ALICE.id, proj.id, "dep-h", [{ provider: "vercel", componentType: "frontend", status: "live" }]);

    const syncRes = await manager.syncProjectStatus(ALICE.id, proj.id);
    expect(syncRes.outcome).toBe("transient_error");

    const overview = (await (
      await fetch(`${baseUrl}/api/dashboard/overview`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { totalProjects: number; liveDeployments: number; deletedProjects: number };
    expect(overview.totalProjects).toBe(1);
    expect(overview.liveDeployments).toBe(1);
    expect(overview.deletedProjects).toBe(0);
  });
});

describe("Phase 3 final security & reliability hardening (H1, M1, M2, M3, L1, L2, L3)", () => {
  it("H1: failed redeploy diagnosis uses logs-only mode and never reads host repository files or returns codeFix", async () => {
    const prompts: string[] = [];
    const fakeAi: AiProvider = {
      name: "fake",
      startChat(systemPrompt) {
        prompts.push(systemPrompt);
        return {
          async ask(prompt) {
            prompts.push(prompt);
            return {
              text: "",
              inputTokens: 10,
              outputTokens: 10,
              toolCall: {
                name: "submit_diagnosis",
                input: {
                  headline: "Build failed",
                  whatHappened: "The build stopped with an error in the log.",
                  file: "server/index.ts",
                  line: 10,
                  fixSteps: ["Check the error message in the log."],
                  codeFix: {
                    file: "server/index.ts",
                    before: "const app = express();",
                    after: "// leaked host code",
                  },
                  confidence: "low",
                },
              },
            };
          },
          async answerTool() {
            throw new Error("unused");
          },
        };
      },
      async streamText() {
        throw new Error("unused");
      },
    };

    const direct = await diagnoseFailure({
      service: "frontend",
      lines: ['  File "server/index.ts", line 10', "server/index.ts:10 Build error", "package.json:1 invalid"],
      plan: { summary: "Frontend redeploy", projectType: "static-html" },
      rootDirectory: ".",
      skipSourceSnippets: true,
      provider: fakeAi,
    });

    expect(prompts.join("\n")).not.toContain("<code file=");
    expect(prompts.join("\n")).not.toContain("createSupabaseHostingAccountsRepository");
    expect(direct.codeFix).toBeUndefined();
    expect(direct.file).toBeUndefined();
    expect(direct.line).toBeUndefined();
    expect(direct.source).toBe("rules+ai");

    // End-to-end through createProjectManager watchRedeploy.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-h1-"));
    tempDirs.push(dataDir);
    const repo = createMemoryDashboardRepo();
    const hostingRepo = createMemoryHostingRepo();
    const store = createDeploymentStore(dataDir);
    const mgrPrompts: string[] = [];
    const manager = createProjectManager({
      repo,
      hostingRepo,
      store,
      getIntegrationConfig: () => testConfig,
      aiProvider: {
        name: "fake",
        startChat() {
          return {
            async ask(prompt) {
              mgrPrompts.push(prompt);
              return {
                text: "",
                inputTokens: 5,
                outputTokens: 5,
                toolCall: {
                  name: "submit_diagnosis",
                  input: {
                    headline: "Build failed",
                    whatHappened: "Check your build logs.",
                    fixSteps: ["Inspect logs."],
                    codeFix: { file: "package.json", before: "{}", after: "{}" },
                    confidence: "low",
                  },
                },
              };
            },
            async answerTool() {
              throw new Error("unused");
            },
          };
        },
        async streamText() {
          throw new Error("unused");
        },
      },
      pollMs: 5,
      redeployTimeoutMs: 5_000,
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (target.includes("/v13/deployments/dpl_src")) {
          return new Response(JSON.stringify({ id: "dpl_src", projectId: "prj_h1", name: "h1-app", readyState: "READY" }), { status: 200 });
        }
        if (target.includes("/v13/deployments") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "dpl_fail_h1", projectId: "prj_h1", name: "h1-app", readyState: "BUILDING" }), { status: 200 });
        }
        if (target.includes("/v13/deployments/dpl_fail_h1")) {
          return new Response(JSON.stringify({ id: "dpl_fail_h1", projectId: "prj_h1", name: "h1-app", readyState: "ERROR", errorMessage: "server/index.ts:10 syntax error" }), { status: 200 });
        }
        if (target.includes("/events")) return new Response(JSON.stringify([]), { status: 200 });
        return new Response(null, { status: 200 });
      },
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_h1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_h1_token_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "d1d1d1d1-d1d1-d1d1-d1d1-d1d1d1d1d1d1",
      name: "h1-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelProjectId: "prj_h1", vercelProviderAccountId: "usr_h1", providerState: "active" });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-h1", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_src" });

    const { result, done } = await manager.startVercelRedeploy(ALICE.id, proj.id);
    await done;
    expect(mgrPrompts.join("\n")).not.toContain("<code file=");
    expect(store.get(result.deploymentId)?.diagnoses?.[0]?.codeFix).toBeUndefined();
  });

  // Windows only lets an administrator create a file symlink.
  it.skipIf(process.platform === "win32")("H1: blocks symlink escapes when diagnosing uploaded projects with source snippets", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-outside-"));
    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-proj-"));
    tempDirs.push(outsideDir, projDir);
    fs.writeFileSync(path.join(outsideDir, "secret.js"), "const SECRET = 'TOP_SECRET_OUTSIDE_VALUE';\n");
    fs.symlinkSync(path.join(outsideDir, "secret.js"), path.join(projDir, "evil.js"));

    const captured: string[] = [];
    const diag = await diagnoseFailure({
      service: "frontend",
      lines: ["evil.js:1 ReferenceError: boom"],
      plan: { summary: "Symlink test", projectType: "react-vite" },
      projectDir: projDir,
      rootDirectory: ".",
      provider: {
        name: "fake",
        startChat() {
          return {
            async ask(prompt) {
              captured.push(prompt);
              return {
                text: "",
                inputTokens: 1,
                outputTokens: 1,
                toolCall: {
                  name: "submit_diagnosis",
                  input: {
                    headline: "Error",
                    whatHappened: "Error occurred.",
                    fixSteps: ["Fix it."],
                    confidence: "low",
                  },
                },
              };
            },
            async answerTool() {
              throw new Error("unused");
            },
          };
        },
        async streamText() {
          throw new Error("unused");
        },
      },
    });
    expect(captured.join("\n")).not.toContain("TOP_SECRET_OUTSIDE_VALUE");
    expect(diag.codeFix).toBeUndefined();
  });

  it("M1: pre-persists queued row, leaves ambiguous timeout outcomes queued, and prevents duplicate retries", async () => {
    let postCalls = 0;
    const { baseUrl, repo, hostingRepo } = await startTestApp(async (url, init) => {
      const target = String(url);
      if (target.includes("/v13/deployments/dpl_src")) {
        return new Response(JSON.stringify({ id: "dpl_src", projectId: "prj_m1", name: "m1-app", readyState: "READY" }), { status: 200 });
      }
      if (target.includes("/v13/deployments") && init?.method === "POST") {
        postCalls += 1;
        throw new Error("ECONNRESET");
      }
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_m1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_m1_token_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "e1e1e1e1-e1e1-e1e1-e1e1-e1e1e1e1e1e1",
      name: "m1-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelProjectId: "prj_m1", vercelProviderAccountId: "usr_m1", providerState: "active" });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-m1", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_src" });

    const first = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json", "Idempotency-Key": "idem_ambiguous_123" },
      body: JSON.stringify({}),
    });
    expect(first.status).toBe(502);
    const body = (await first.json()) as { outcomeUnknown?: boolean; code?: string };
    expect(body.outcomeUnknown).toBe(true);
    expect(body.code).toBe("outcome_unknown");

    // Pre-persisted row stays "queued" (never falsely claimed as failed).
    const attempt = repo.deployments.find((d) => d.idempotencyKey === "idem_ambiguous_123")!;
    expect(attempt.status).toBe("queued");

    // Retrying with the same idempotencyKey deduplicates without hitting Vercel again!
    const retry = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json", "Idempotency-Key": "idem_ambiguous_123" },
      body: JSON.stringify({}),
    });
    expect(retry.status).toBe(200);
    expect((await retry.json()).deduped).toBe(true);
    expect(postCalls).toBe(1);
  });

  it("M2: verifies personal account identity, blocks legacy name-only delete, and ignores ambiguous 404s", async () => {
    const sqlPath = path.resolve(import.meta.dirname, "../../supabase/migrations/004_phase3_account_identity.sql");
    const sql = fs.readFileSync(sqlPath, "utf8").toLowerCase();
    expect(sql).toContain("begin;");
    expect(sql).toContain("vercel_provider_account_id");
    expect(sql).not.toMatch(/update\s+public\.projects\s+set\s+vercel_provider_account_id/);

    let deleteCalls = 0;
    const { baseUrl, repo, hostingRepo, manager } = await startTestApp(async (url, init) => {
      if (init?.method === "DELETE") {
        deleteCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (String(url).includes("/v9/projects/")) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_personal_b",
      accountName: "Personal B",
      installationId: "icfg_b",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_b_token_123456",
      tokenExpiresAt: null,
    });

    // Personal A project must NOT be deleted by Personal B (even though both have teamId = null!).
    const projA = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "f1f1f1f1-f1f1-f1f1-f1f1-f1f1f1f1f1f1",
      name: "shared-name",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, projA.id, {
      vercelProjectId: "prj_a_only",
      vercelProviderAccountId: "usr_personal_a",
      providerState: "active",
    });
    await repo.createDeploymentRows(ALICE.id, projA.id, "dep-pa", [{ provider: "vercel", componentType: "frontend", status: "live" }]);

    const mismatchDel = await fetch(`${baseUrl}/api/projects/${projA.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "shared-name" }),
    });
    expect(mismatchDel.status).toBe(409);
    expect((await mismatchDel.json()).code).toBe("account_mismatch");
    expect(deleteCalls).toBe(0);

    // Legacy name-only project with no prj_... and no providerAccountId must NOT be deleted or marked deleted on 404.
    const legacy = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "f2f2f2f2-f2f2-f2f2-f2f2-f2f2f2f2f2f2",
      name: "legacy-site",
      framework: "Static HTML",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, legacy.id, {
      vercelProjectName: "legacy-site",
      providerState: "unknown",
    });
    await repo.createDeploymentRows(ALICE.id, legacy.id, "dep-leg", [{ provider: "vercel", componentType: "frontend", status: "live" }]);

    const legacyDel = await fetch(`${baseUrl}/api/projects/${legacy.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "legacy-site" }),
    });
    expect(legacyDel.status).toBe(409);
    expect((await legacyDel.json()).code).toBe("ambiguous_identity");
    expect(deleteCalls).toBe(0);

    const legacySync = await manager.syncProjectStatus(ALICE.id, legacy.id);
    expect(legacySync.outcome).toBe("reconnect_required");
    expect(repo.projects.find((p) => p.id === legacy.id)?.providerState).not.toBe("deleted");
  });

  it("M3: enforces rate limiting on management/sync routes and requires auth on pasted-token endpoint", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-m3-"));
    tempDirs.push(dataDir);
    const repo = createMemoryDashboardRepo();
    const hostingRepo = createMemoryHostingRepo();
    const store = createDeploymentStore(dataDir);
    const tokenStore = new EncryptedTokenStore(encKey);

    const app = express();
    app.use(session({ secret: "s", resave: false, saveUninitialized: false }));
    app.use(
      "/api",
      createProjectsRouter({
        repo,
        hostingRepo,
        store,
        auth: { verifyToken },
        getIntegrationConfig: () => ({ ...testConfig, allowPastedToken: true }),
        managementRateLimit: { maxRequests: 1, windowMs: 60_000 },
        syncRateLimit: { maxRequests: 1, windowMs: 60_000 },
      }).router,
    );
    app.use(
      "/api",
      createIntegrationRouter({
        tokenStore,
        hostingRepo,
        nonceStore: createMemoryOAuthNonceStore(),
        getConfig: () => ({ ...testConfig, allowPastedToken: true }),
        verifyToken,
      }),
    );

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2",
      name: "rl-app",
      framework: "Vite",
      projectType: "frontend",
    });

    // Rename rate limit: 1st succeeds, 2nd returns 429 with Retry-After.
    expect(
      (await fetch(`${base}/api/projects/${proj.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "rl-app-2" }),
      })).status,
    ).toBe(200);
    const rlRename = await fetch(`${base}/api/projects/${proj.id}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "rl-app-3" }),
    });
    expect(rlRename.status).toBe(429);
    expect(rlRename.headers.get("retry-after")).toBeTruthy();

    // Sync rate limit: 1st succeeds, 2nd returns 429.
    expect((await fetch(`${base}/api/dashboard/sync`, { method: "POST", headers: { Authorization: "Bearer alice" } })).status).toBe(200);
    expect((await fetch(`${base}/api/dashboard/sync`, { method: "POST", headers: { Authorization: "Bearer alice" } })).status).toBe(429);

    // Pasted-token route requires authentication even when ALLOW_PASTED_TOKEN=true.
    const unauthToken = await fetch(`${base}/api/integrations/vercel/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "vcp_pasted_1234567890" }),
    });
    expect(unauthToken.status).toBe(401);
  });

  it("L1, L2, and L3: prevents deleted resurrection, fails closed on nonce error, and preserves uploadedProjectIds on disconnect", async () => {
    // L1: Verify watchRedeploy does NOT flip a freshly deleted project back to "active".
    const { repo, hostingRepo, manager } = await startTestApp(async (url, init) => {
      const target = String(url);
      if (target.includes("/v13/deployments/dpl_l1_src")) {
        return new Response(JSON.stringify({ id: "dpl_l1_src", projectId: "prj_l1", name: "l1-app", readyState: "READY" }), { status: 200 });
      }
      if (target.includes("/v13/deployments") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "dpl_l1_new", projectId: "prj_l1", name: "l1-app", readyState: "BUILDING" }), { status: 200 });
      }
      if (target.includes("/v13/deployments/dpl_l1_new")) {
        // Simulate deletion occurring while redeploy is finishing.
        const p = repo.projects.find((item) => item.name === "l1-app");
        if (p) p.providerState = "deleted";
        return new Response(JSON.stringify({ id: "dpl_l1_new", projectId: "prj_l1", name: "l1-app", readyState: "READY", url: "l1.vercel.app" }), { status: 200 });
      }
      if (target.includes("/events")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_l1",
      accountName: "Alice",
      installationId: "icfg_1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_l1_token_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "b3b3b3b3-b3b3-b3b3-b3b3-b3b3b3b3b3b3",
      name: "l1-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, { vercelProjectId: "prj_l1", vercelProviderAccountId: "usr_l1", providerState: "active" });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-l1", [{ provider: "vercel", componentType: "frontend", status: "live" }]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_l1_src" });

    const { done } = await manager.startVercelRedeploy(ALICE.id, proj.id);
    await done;
    expect(repo.projects.find((p) => p.id === proj.id)?.providerState).toBe("deleted");

    // L2 & L3: Nonce DB error fails closed with 503; disconnect preserves uploadedProjectIds.
    const app = express();
    app.use(session({ secret: "s2", resave: false, saveUninitialized: false }));
    app.post("/api/test-upload-marker", (req, res) => {
      req.session.uploadedProjectIds = ["proj-keep-123"];
      req.session.vercel = { sessionKey: "k1", accountName: "Test", isTeam: false, teamId: null, installationId: null };
      req.session.save(() => res.json({ ok: true }));
    });
    app.get("/api/test-upload-marker", (req, res) => {
      res.json({ uploadedProjectIds: req.session.uploadedProjectIds ?? [], vercel: req.session.vercel ?? null });
    });
    app.use(
      "/api",
      createIntegrationRouter({
        tokenStore: new EncryptedTokenStore(encKey),
        hostingRepo,
        nonceStore: {
          async hasConsumed() {
            throw new Error("DB down");
          },
          async consume() {
            throw new Error("DB down");
          },
        },
        getConfig: () => testConfig,
        verifyToken,
      }),
    );

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const install = await fetch(`${base}/api/integrations/vercel/install`, { redirect: "manual" });
    const state = new URL(install.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = (install.headers.get("set-cookie") ?? "").split(";")[0];
    const cbFailClosed = await fetch(
      `${base}/api/integrations/vercel/callback?code=c1&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { Cookie: stateCookie } },
    );
    expect(cbFailClosed.status).toBe(503);

    // L3: Disconnect clears vercel session state while keeping uploadedProjectIds.
    const mark = await fetch(`${base}/api/test-upload-marker`, { method: "POST" });
    const sessCookie = (mark.headers.get("set-cookie") ?? "").split(";")[0];
    await fetch(`${base}/api/integrations/vercel/disconnect`, {
      method: "POST",
      headers: { Cookie: sessCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ revokeAtProvider: false }),
    });
    const after = (await (await fetch(`${base}/api/test-upload-marker`, { headers: { Cookie: sessCookie } })).json()) as {
      uploadedProjectIds: string[];
      vercel: unknown;
    };
    expect(after.uploadedProjectIds).toEqual(["proj-keep-123"]);
    expect(after.vercel).toBeNull();
  });
});

describe("Phase 3 pre-commit verification regressions", () => {
  it("marks pre-persisted redeploy failed, logs failure, redacts secrets, and releases lock on explicit Vercel rejection", async () => {
    let rejectionStatus = 403;
    let rejectionBody = { error: { code: "forbidden", message: "Denied for vcp_reject_secret_123456" } };

    const { baseUrl, repo, hostingRepo } = await startTestApp(async (url, init) => {
      const target = String(url);
      if (target.includes("/v13/deployments/dpl_rej_src")) {
        return new Response(
          JSON.stringify({ id: "dpl_rej_src", projectId: "prj_rej", name: "rej-app", readyState: "READY" }),
          { status: 200 },
        );
      }
      if (target.includes("/v13/deployments") && init?.method === "POST") {
        return new Response(JSON.stringify(rejectionBody), {
          status: rejectionStatus,
          ...(rejectionStatus === 429 ? { headers: { "Retry-After": "18" } } : {}),
        });
      }
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_rej",
      accountName: "Alice",
      installationId: "icfg_rej",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_reject_secret_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "c1c1c1c1-c1c1-c1c1-c1c1-c1c1c1c1c1c1",
      name: "rej-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, {
      vercelProjectId: "prj_rej",
      vercelProviderAccountId: "usr_rej",
      providerState: "active",
    });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-rej", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_rej_src" });

    // Case 1: 429 rate-limit rejection marks queued row failed, sets Retry-After, releases lock.
    rejectionStatus = 429;
    rejectionBody = { error: { code: "rate_limited", message: "Slow down vcp_reject_secret_123456" } };
    const rlRes = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json", "Idempotency-Key": "idem_reject_429" },
      body: JSON.stringify({}),
    });
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get("retry-after")).toBe("18");
    const rlAttempt = repo.deployments.find((d) => d.idempotencyKey === "idem_reject_429")!;
    expect(rlAttempt.status).toBe("failed");
    expect(rlAttempt.completedAt).toBeTruthy();
    expect(rlAttempt.errorSummary).not.toContain("vcp_reject_secret_123456");
    expect(repo.projects.find((p) => p.id === proj.id)?.activeOperation).toBeNull();

    // Case 2: 400 explicit rejection redacts token, records failed operation, leaves lock released.
    rejectionStatus = 400;
    rejectionBody = { error: { code: "bad_request", message: "Rejected bad payload vcp_reject_secret_123456" } };
    const badRes = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json", "Idempotency-Key": "idem_reject_400" },
      body: JSON.stringify({}),
    });
    expect(badRes.status).toBe(502);
    const badBody = (await badRes.json()) as { error: string; outcomeUnknown?: boolean };
    expect(badBody.outcomeUnknown).toBeUndefined();
    expect(badBody.error).not.toContain("vcp_reject_secret_123456");
    const badAttempt = repo.deployments.find((d) => d.idempotencyKey === "idem_reject_400")!;
    expect(badAttempt.status).toBe("failed");
    expect(repo.operations.filter((o) => o.operation === "redeploy" && o.status === "failed").length).toBeGreaterThanOrEqual(2);
    expect(repo.projects.find((p) => p.id === proj.id)?.activeOperation).toBeNull();

    // Case 3: 403 auth rejection marks account invalid and marks attempt failed.
    rejectionStatus = 403;
    rejectionBody = { error: { code: "forbidden", message: "Denied for vcp_reject_secret_123456" } };
    const authRes = await fetch(`${baseUrl}/api/projects/${proj.id}/redeploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json", "Idempotency-Key": "idem_reject_403" },
      body: JSON.stringify({}),
    });
    expect(authRes.status).toBe(403);
    expect(repo.deployments.find((d) => d.idempotencyKey === "idem_reject_403")?.status).toBe("failed");
    expect(hostingRepo.rows[0].status).toBe("invalid");
    expect(repo.projects.find((p) => p.id === proj.id)?.activeOperation).toBeNull();
  });

  it("returns 202 with persistenceWarning and keeps accepted Vercel redeploy live when DB update fails after acceptance", async () => {
    const { repo, hostingRepo, store, manager } = await startTestApp(async (url, init) => {
      const target = String(url);
      if (target.includes("/v13/deployments/dpl_db_src")) {
        return new Response(
          JSON.stringify({ id: "dpl_db_src", projectId: "prj_dbfail", name: "dbfail-app", readyState: "READY" }),
          { status: 200 },
        );
      }
      if (target.includes("/v13/deployments") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "dpl_db_accepted", projectId: "prj_dbfail", name: "dbfail-app", readyState: "BUILDING", url: "dbfail-app.vercel.app" }),
          { status: 200 },
        );
      }
      if (target.includes("/v13/deployments/dpl_db_accepted")) {
        return new Response(
          JSON.stringify({ id: "dpl_db_accepted", projectId: "prj_dbfail", name: "dbfail-app", readyState: "READY", url: "dbfail-app.vercel.app" }),
          { status: 200 },
        );
      }
      if (target.includes("/events")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(null, { status: 200 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_dbfail",
      accountName: "Alice",
      installationId: "icfg_db",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_dbfail_token_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "c2c2c2c2-c2c2-c2c2-c2c2-c2c2c2c2c2c2",
      name: "dbfail-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, {
      vercelProjectId: "prj_dbfail",
      vercelProviderAccountId: "usr_dbfail",
      providerState: "active",
    });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-dbfail", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, { providerDeploymentId: "dpl_db_src" });

    // Fail the FIRST post-acceptance DB update while allowing subsequent watcher retries to succeed.
    const realUpdate = repo.updateDeploymentById!.bind(repo);
    let failOnce = true;
    repo.updateDeploymentById = async (uid, depId, patch) => {
      if (failOnce && patch.providerDeploymentId === "dpl_db_accepted") {
        failOnce = false;
        throw new Error("Simulated transient DB write failure");
      }
      return realUpdate(uid, depId, patch);
    };

    const { result, done } = await manager.startVercelRedeploy(ALICE.id, proj.id, {
      idempotencyKey: "idem_dbfail_accept",
    });
    expect(result.providerDeploymentId).toBe("dpl_db_accepted");
    expect(result.persistenceWarning).toMatch(/updating local history failed/i);
    // Capture runtime state immediately after acceptance warning before watcher finishes.
    const snapshotAfterStart = store.get(result.deploymentId);
    expect(snapshotAfterStart?.historySaved).toBe(false);
    expect(snapshotAfterStart?.persistenceWarning).toMatch(/updating local history failed/i);

    await done;
    const saved = repo.deployments.find((d) => d.idempotencyKey === "idem_dbfail_accept")!;
    expect(saved.status).toBe("live");
    expect(saved.providerDeploymentId).toBe("dpl_db_accepted");
    expect(repo.projects.find((p) => p.id === proj.id)?.activeOperation).toBeNull();
  });

  it("recovers stuck redeploys with providerDeploymentId after restart while leaving ambiguous null-ID queued rows untouched", async () => {
    const { repo, hostingRepo, manager } = await startTestApp(async (url) => {
      const target = String(url);
      if (target.includes("/v9/projects/prj_restart")) {
        return new Response(JSON.stringify({ id: "prj_restart", name: "restart-app", accountId: "usr_restart" }), { status: 200 });
      }
      if (target.includes("/v13/deployments/dpl_restart_known")) {
        return new Response(
          JSON.stringify({ id: "dpl_restart_known", projectId: "prj_restart", name: "restart-app", readyState: "READY", url: "restart-app.vercel.app" }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_restart",
      accountName: "Alice",
      installationId: "icfg_r",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_restart_token_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "c3c3c3c3-c3c3-c3c3-c3c3-c3c3c3c3c3c3",
      name: "restart-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, {
      vercelProjectId: "prj_restart",
      vercelProviderAccountId: "usr_restart",
      providerState: "active",
    });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-orig-r", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);

    const knownAttempt = await repo.createRedeployRow!({
      userId: ALICE.id,
      projectId: proj.id,
      appDeploymentId: "app-known",
      sourceDeploymentId: orig.id,
      providerDeploymentId: "dpl_restart_known",
      providerResourceId: "restart-app",
      vercelProjectId: "prj_restart",
      teamId: null,
      status: "building",
    });
    knownAttempt.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();
    repo.deployments.find((d) => d.id === knownAttempt.id)!.createdAt = knownAttempt.createdAt;

    const ambiguousAttempt = await repo.createRedeployRow!({
      userId: ALICE.id,
      projectId: proj.id,
      appDeploymentId: "app-ambig",
      sourceDeploymentId: orig.id,
      providerDeploymentId: null,
      providerResourceId: "restart-app",
      vercelProjectId: "prj_restart",
      teamId: null,
      idempotencyKey: "idem_restart_ambig",
      status: "queued",
    });
    ambiguousAttempt.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();
    repo.deployments.find((d) => d.id === ambiguousAttempt.id)!.createdAt = ambiguousAttempt.createdAt;

    const recovered = await manager.recoverInterruptedDeployments();
    expect(recovered).toBe(1);
    expect(repo.deployments.find((d) => d.id === knownAttempt.id)?.status).toBe("live");
    // Ambiguous pre-persisted attempt with no providerDeploymentId must stay queued (never guessed as failed).
    const ambigAfter = repo.deployments.find((d) => d.id === ambiguousAttempt.id)!;
    expect(ambigAfter.status).toBe("queued");
    expect(ambigAfter.providerDeploymentId).toBeNull();
  });

  it("blocks unauthenticated and cross-user requests on all project management endpoints with zero provider calls", async () => {
    let providerCalls = 0;
    const { baseUrl, repo, hostingRepo } = await startTestApp(async () => {
      providerCalls += 1;
      return new Response(null, { status: 204 });
    });

    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_authz",
      accountName: "Alice",
      installationId: "icfg_az",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_authz_alice_123456",
      tokenExpiresAt: null,
    });
    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "c4c4c4c4-c4c4-c4c4-c4c4-c4c4c4c4c4c4",
      name: "alice-private",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, {
      vercelProjectId: "prj_alice_priv",
      vercelProviderAccountId: "usr_authz",
      providerState: "active",
    });
    const [dep] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-az", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, dep.id, { providerDeploymentId: "dpl_alice_priv" });

    const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "PATCH", path: `/api/projects/${proj.id}`, body: { name: "hacked" } },
      { method: "POST", path: `/api/projects/${proj.id}/archive` },
      { method: "POST", path: `/api/projects/${proj.id}/restore` },
      { method: "POST", path: `/api/projects/${proj.id}/redeploy`, body: {} },
      { method: "DELETE", path: `/api/projects/${proj.id}/vercel`, body: { confirmName: "alice-private" } },
      { method: "POST", path: `/api/projects/${proj.id}/sync` },
      { method: "POST", path: "/api/dashboard/sync", body: { mode: "manual" } },
    ];

    for (const ep of endpoints) {
      const unauth = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { "Content-Type": "application/json" } : undefined,
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(unauth.status, `unauth ${ep.method} ${ep.path}`).toBe(401);

      const bob = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          Authorization: "Bearer bob",
          ...(ep.body ? { "Content-Type": "application/json" } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      if (ep.path === "/api/dashboard/sync") {
        expect(bob.status).toBe(200);
        expect((await bob.json()).results).toEqual([]);
      } else {
        expect(bob.status, `bob ${ep.method} ${ep.path}`).toBe(404);
      }
    }

    expect(providerCalls).toBe(0);
    const aliceProj = repo.projects.find((p) => p.id === proj.id)!;
    expect(aliceProj.name).toBe("alice-private");
    expect(aliceProj.archivedAt).toBeNull();
    expect(aliceProj.providerState).toBe("active");
  });

  it("supports legacy team projects where vercel_team_id is NULL but vercel_provider_account_id holds the team ID", async () => {
    let deleteCalls = 0;
    const { baseUrl, repo, hostingRepo, manager } = await startTestApp(async (url, init) => {
      const target = String(url);
      if (init?.method === "DELETE") {
        deleteCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (target.includes("/v9/projects/prj_legacy_team")) {
        return new Response(
          JSON.stringify({ id: "prj_legacy_team", name: "legacy-team-app", accountId: "team_legacy_123" }),
          { status: 200 },
        );
      }
      if (target.includes("/v13/deployments/dpl_leg_team")) {
        return new Response(
          JSON.stringify({ id: "dpl_leg_team", projectId: "prj_legacy_team", name: "legacy-team-app", readyState: "READY" }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 200 });
    });

    const proj = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "c5c5c5c5-c5c5-c5c5-c5c5-c5c5c5c5c5c5",
      name: "legacy-team-app",
      framework: "Vite",
      projectType: "frontend",
    });
    await repo.updateProjectMetadata!(ALICE.id, proj.id, {
      vercelProjectId: "prj_legacy_team",
      vercelProjectName: "legacy-team-app",
      vercelTeamId: null,
      vercelProviderAccountId: "team_legacy_123",
      providerState: "active",
    });
    const [orig] = await repo.createDeploymentRows(ALICE.id, proj.id, "dep-leg-team", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);
    await repo.updateDeploymentById!(ALICE.id, orig.id, {
      providerDeploymentId: "dpl_leg_team",
      teamId: null,
    });

    // Different team is blocked with 409 team_mismatch.
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "team_other_999",
      accountName: "Other Team",
      installationId: "icfg_ot",
      teamId: "team_other_999",
      isTeam: true,
      accessToken: "vcp_other_team_123456",
      tokenExpiresAt: null,
    });
    const wrongTeamDel = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "legacy-team-app" }),
    });
    expect(wrongTeamDel.status).toBe(409);
    expect((await wrongTeamDel.json()).code).toBe("team_mismatch");
    expect(deleteCalls).toBe(0);

    // Personal account is blocked with 409 account_mismatch.
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "usr_personal_1",
      accountName: "Personal",
      installationId: "icfg_p1",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_personal_1_123456",
      tokenExpiresAt: null,
    });
    const personalDel = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "legacy-team-app" }),
    });
    expect(personalDel.status).toBe(409);
    expect((await personalDel.json()).code).toBe("account_mismatch");
    expect(deleteCalls).toBe(0);

    // Matching team succeeds for sync and delete even though vercel_team_id is NULL.
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "team_legacy_123",
      accountName: "Legacy Team",
      installationId: "icfg_lt",
      teamId: "team_legacy_123",
      isTeam: true,
      accessToken: "vcp_legacy_team_123456",
      tokenExpiresAt: null,
    });
    const syncRes = await manager.syncProjectStatus(ALICE.id, proj.id);
    expect(syncRes.outcome).toBe("synced");

    const okDel = await fetch(`${baseUrl}/api/projects/${proj.id}/vercel`, {
      method: "DELETE",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "legacy-team-app" }),
    });
    expect(okDel.status).toBe(200);
    expect(deleteCalls).toBe(1);
    expect(repo.projects.find((p) => p.id === proj.id)?.providerState).toBe("deleted");
  });

  it("enforces OTP cooldown, duplicate-send prevention, and rate-limit countdown transitions", () => {
    expect(RESEND_COOLDOWN_SEC).toBe(60);
    expect(canRequestOtp(false, 0)).toBe(true);
    // Duplicate in-flight submit blocked even when cooldown is 0.
    expect(canRequestOtp(true, 0)).toBe(false);
    // Resend blocked while cooldown timer is active.
    expect(canRequestOtp(false, 12)).toBe(false);
    expect(canRequestOtp(true, 12)).toBe(false);

    // Successful send starts standard 60s cooldown.
    expect(nextOtpCooldown({ error: null })).toBe(60);
    // Non-rate-limit error leaves existing cooldown untouched.
    expect(nextOtpCooldown({ error: "Enter a valid email address." })).toBeNull();
    // Rate-limit errors propagate parsed Retry-After countdown.
    const rateLimited = friendlyAuthError(
      "For security purposes, you can only request this after 29 seconds.",
      429,
      "over_request_rate_limit",
    );
    expect(nextOtpCooldown({ error: rateLimited.message, retryAfterSec: rateLimited.retryAfterSec })).toBe(29);
    // Countdown ticks down cleanly and clamps at 0.
    expect(tickCooldown(3)).toBe(2);
    expect(tickCooldown(1)).toBe(0);
    expect(tickCooldown(0)).toBe(0);
  });
});
