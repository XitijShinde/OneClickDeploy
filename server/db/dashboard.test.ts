import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Plan } from "../../shared/plan.js";
import type { AuthUser } from "../auth/supabase.js";
import { createDashboardRouter } from "../dashboard/routes.js";
import { createDeploymentStore } from "../deploy/records.js";
import { createDeployRouter, runDeployment } from "../deploy/routes.js";
import {
  buildProjectListItems,
  computeDashboardOverview,
  filterAndPaginateProjects,
  type ComponentDeploymentRecord,
  type DashboardRepository,
  type ProjectRecord,
} from "./repository.js";
import {
  aggregateProjectStatus,
  canTransitionStatus,
  inferProjectType,
  mapRenderStatus,
  mapVercelStatus,
  safeHttpUrl,
  sanitizeErrorSummary,
  sanitizeSensitiveText,
} from "./status.js";

const ALICE: AuthUser = { id: "usr-alice", email: "alice@example.com", name: "Alice", avatarUrl: null, providers: ["google"] };
const BOB: AuthUser = { id: "usr-bob", email: "bob@example.com", name: "Bob", avatarUrl: null, providers: ["email"] };
const EMPTY_USER: AuthUser = { id: "usr-new", email: "new@example.com", name: "New", avatarUrl: null, providers: ["email"] };

const servers: http.Server[] = [];
const tempDirs: string[] = [];

function createMemoryRepo(configured = true): DashboardRepository & {
  projects: ProjectRecord[];
  deployments: ComponentDeploymentRecord[];
  failUpdates: boolean;
} {
  const projects: ProjectRecord[] = [];
  const deployments: ComponentDeploymentRecord[] = [];
  let failUpdates = false;

  const repo: DashboardRepository & {
    projects: ProjectRecord[];
    deployments: ComponentDeploymentRecord[];
    failUpdates: boolean;
  } = {
    projects,
    deployments,
    get failUpdates() {
      return failUpdates;
    },
    set failUpdates(value: boolean) {
      failUpdates = value;
    },
    isConfigured: () => configured,

    async upsertProject(input) {
      const existing = projects.find(
        (p) => p.userId === input.userId && p.appProjectId === input.appProjectId,
      );
      if (existing) {
        existing.name = input.name;
        existing.framework = input.framework;
        existing.projectType = input.projectType;
        existing.updatedAt = new Date().toISOString();
        return { ...existing };
      }
      const created: ProjectRecord = {
        id: crypto.randomUUID(),
        userId: input.userId,
        appProjectId: input.appProjectId,
        name: input.name,
        framework: input.framework,
        projectType: input.projectType,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      projects.push(created);
      return { ...created };
    },

    async createDeploymentRows(userId, projectId, appDeploymentId, components) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) throw new Error("Project ownership verification failed.");

      const saved: ComponentDeploymentRecord[] = [];
      for (const component of components) {
        const dup = deployments.find(
          (d) =>
            d.projectId === projectId &&
            d.appDeploymentId === appDeploymentId &&
            d.provider === component.provider &&
            d.componentType === component.componentType,
        );
        if (dup) {
          saved.push({ ...dup });
          continue;
        }
        const now = new Date().toISOString();
        const row: ComponentDeploymentRecord = {
          id: crypto.randomUUID(),
          projectId,
          appDeploymentId,
          provider: component.provider,
          componentType: component.componentType,
          providerDeploymentId: null,
          providerResourceId: null,
          status: component.status ?? "queued",
          liveUrl: null,
          errorSummary: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        };
        deployments.push(row);
        saved.push({ ...row });
      }
      return saved;
    },

    async updateComponentDeployment(userId, appDeploymentId, provider, componentType, patch) {
      if (failUpdates) throw new Error("Internal database connection string leaked secret");
      const current = deployments.find((d) => {
        const project = projects.find((p) => p.id === d.projectId);
        return (
          project?.userId === userId &&
          d.appDeploymentId === appDeploymentId &&
          d.provider === provider &&
          d.componentType === componentType
        );
      });
      if (!current) return null;

      const nextStatus = patch.status ?? current.status;
      if (canTransitionStatus(current.status, nextStatus)) {
        current.status = nextStatus;
        if (patch.completedAt !== undefined) current.completedAt = patch.completedAt;
      }
      if (patch.providerDeploymentId !== undefined) current.providerDeploymentId = patch.providerDeploymentId;
      if (patch.providerResourceId !== undefined) current.providerResourceId = patch.providerResourceId;
      if (patch.liveUrl !== undefined) current.liveUrl = safeHttpUrl(patch.liveUrl);
      if (patch.errorSummary !== undefined) {
        current.errorSummary = patch.errorSummary
          ? sanitizeErrorSummary(patch.errorSummary, patch.extraSecrets)
          : null;
      }
      current.updatedAt = new Date().toISOString();
      return { ...current };
    },

    async getOverview(userId) {
      const ownProjects = projects.filter((p) => p.userId === userId);
      const ownIds = new Set(ownProjects.map((p) => p.id));
      const ownDeps = deployments.filter((d) => ownIds.has(d.projectId));
      return computeDashboardOverview(ownProjects, ownDeps);
    },

    async listProjects(userId, query) {
      const ownProjects = projects.filter((p) => p.userId === userId);
      const ownIds = new Set(ownProjects.map((p) => p.id));
      const ownDeps = deployments.filter((d) => ownIds.has(d.projectId));
      return filterAndPaginateProjects(buildProjectListItems(ownProjects, ownDeps), query);
    },

    async getProjectDetails(userId, projectId) {
      const project = projects.find((p) => p.id === projectId && p.userId === userId);
      if (!project) return null;
      const ownDeps = deployments.filter((d) => d.projectId === projectId);
      const item = buildProjectListItems([project], ownDeps)[0];
      return {
        project,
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
      const sorted = deployments
        .filter((d) => d.projectId === projectId)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const total = sorted.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const safePage = Math.min(Math.max(1, page), totalPages);
      const start = (safePage - 1) * pageSize;
      return {
        items: sorted.slice(start, start + pageSize),
        total,
        page: safePage,
        pageSize,
        totalPages,
      };
    },
  };
  return repo;
}

const verifier = async (token: string): Promise<AuthUser | null> => {
  if (token === "alice") return ALICE;
  if (token === "bob") return BOB;
  if (token === "new") return EMPTY_USER;
  return null;
};

async function startDashboardServer(repo: DashboardRepository, dataDir?: string) {
  const app = express();
  app.use("/api", createDashboardRouter({ repo, auth: { verifyToken: verifier } }));
  if (dataDir) {
    app.use(
      "/api",
      createDeployRouter(dataDir, createDeploymentStore(dataDir), {
        auth: { verifyToken: verifier },
        dashboardRepo: repo,
      }),
    );
  }
  const server = await new Promise<http.Server>((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SQL migration RLS and grants verification", () => {
  it("enables RLS, revokes browser write access, and avoids destructive statements", () => {
    const sqlPath = path.resolve(import.meta.dirname, "../../supabase/migrations/001_phase2_dashboard.sql");
    const sql = fs.readFileSync(sqlPath, "utf8").toLowerCase();

    expect(sql).toContain("alter table public.projects enable row level security;");
    expect(sql).toContain("alter table public.deployments enable row level security;");
    expect(sql).toContain("revoke all on table public.projects from public, anon, authenticated;");
    expect(sql).toContain("revoke all on table public.deployments from public, anon, authenticated;");
    expect(sql).toContain("grant select on table public.projects to authenticated;");
    expect(sql).toContain("grant select on table public.deployments to authenticated;");
    expect(sql).not.toMatch(/grant\s+(all|insert|update|delete)[^;]*\bto\s+(anon|authenticated|public)\b/);
    expect(sql).not.toContain("drop table");
    expect(sql).not.toContain("truncate ");
    expect(sql).toContain("unique (user_id, app_project_id)");
    expect(sql).toContain("unique (project_id, app_deployment_id, provider, component_type)");
  });
});

describe("Status mapping, transitions, aggregation, and sanitization", () => {
  it("maps Vercel and Render statuses into normalized values", () => {
    expect(mapVercelStatus("QUEUED")).toBe("queued");
    expect(mapVercelStatus("BUILDING")).toBe("building");
    expect(mapVercelStatus("READY")).toBe("live");
    expect(mapVercelStatus("ERROR")).toBe("failed");
    expect(mapVercelStatus("CANCELED")).toBe("cancelled");

    expect(mapRenderStatus("created")).toBe("queued");
    expect(mapRenderStatus("build_in_progress")).toBe("building");
    expect(mapRenderStatus("pre_deploy_in_progress")).toBe("deploying");
    expect(mapRenderStatus("starting")).toBe("deploying");
    expect(mapRenderStatus("waking")).toBe("deploying");
    expect(mapRenderStatus("live")).toBe("live");
    expect(mapRenderStatus("build_failed")).toBe("failed");
    expect(mapRenderStatus("canceled")).toBe("cancelled");
  });

  it("prevents out-of-order updates from overwriting newer or terminal statuses", () => {
    expect(canTransitionStatus("live", "building")).toBe(false);
    expect(canTransitionStatus("failed", "deploying")).toBe(false);
    expect(canTransitionStatus("cancelled", "live")).toBe(false);
    expect(canTransitionStatus("building", "queued")).toBe(false);
    expect(canTransitionStatus("queued", "building")).toBe(true);
    expect(canTransitionStatus("building", "deploying")).toBe(true);
    expect(canTransitionStatus("deploying", "live")).toBe(true);
    expect(canTransitionStatus("live", "live")).toBe(true);
  });

  it("never marks a full-stack project live when any component failed or is incomplete", () => {
    expect(aggregateProjectStatus([{ status: "live" }, { status: "live" }])).toBe("live");
    expect(aggregateProjectStatus([{ status: "live" }, { status: "failed" }])).toBe("failed");
    expect(aggregateProjectStatus([{ status: "live" }, { status: "building" }])).toBe("building");
    expect(aggregateProjectStatus([{ status: "live" }, { status: "cancelled" }])).toBe("cancelled");
    expect(inferProjectType([{ role: "frontend", platform: "vercel" }, { role: "backend", platform: "render" }])).toBe("fullstack");
  });

  it("sanitizes secrets, bearer tokens, URL creds, and supplied env vars", () => {
    const cleaned = sanitizeErrorSummary(
      "Failed calling https://admin:superpass@api.example.com?token=abc123 with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and MY_ENV_SECRET_VAL",
      ["MY_ENV_SECRET_VAL"],
    );
    expect(cleaned).not.toContain("superpass");
    expect(cleaned).not.toContain("abc123");
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).not.toContain("MY_ENV_SECRET_VAL");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("https://user:pass@site.vercel.app/path")).toBe("https://site.vercel.app/path");
    expect(sanitizeSensitiveText("Bearer secret_token_xyz")).toBe("Bearer [REDACTED]");
  });
});

describe("Dashboard API routes, isolation, filtering, and duplicate prevention", () => {
  it("enforces auth (401), unconfigured DB (503), and genuine empty dashboard", async () => {
    const unconfiguredRepo = createMemoryRepo(false);
    const unconfiguredBase = await startDashboardServer(unconfiguredRepo);
    expect((await fetch(`${unconfiguredBase}/api/dashboard/overview`)).status).toBe(401);
    expect(
      (await fetch(`${unconfiguredBase}/api/dashboard/overview`, { headers: { Authorization: "Bearer new" } })).status,
    ).toBe(503);

    const repo = createMemoryRepo(true);
    const base = await startDashboardServer(repo);
    const emptyRes = await fetch(`${base}/api/dashboard/overview`, { headers: { Authorization: "Bearer new" } });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({
      totalProjects: 0,
      liveDeployments: 0,
      inProgressDeployments: 0,
      failedDeployments: 0,
      archivedProjects: 0,
      deletedProjects: 0,
      providersUsed: [],
      recentDeployments: [],
    });
  });

  it("prevents duplicates, isolates users, computes real stats, and filters/sorts/paginates", async () => {
    const repo = createMemoryRepo(true);
    const p1 = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "11111111-1111-1111-1111-111111111111",
      name: "alpha-fullstack",
      framework: "React / Express",
      projectType: "fullstack",
    });
    const p1Again = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "11111111-1111-1111-1111-111111111111",
      name: "alpha-fullstack",
      framework: "React / Express",
      projectType: "fullstack",
    });
    expect(p1Again.id).toBe(p1.id);

    await repo.createDeploymentRows(ALICE.id, p1.id, "dep-1", [
      { provider: "vercel", componentType: "frontend", status: "queued" },
      { provider: "render", componentType: "backend", status: "queued" },
    ]);
    // Duplicate retry with identical key must not add extra rows.
    await repo.createDeploymentRows(ALICE.id, p1.id, "dep-1", [
      { provider: "vercel", componentType: "frontend", status: "queued" },
    ]);
    expect(repo.deployments).toHaveLength(2);

    await repo.updateComponentDeployment(ALICE.id, "dep-1", "vercel", "frontend", {
      status: "live",
      providerDeploymentId: "dpl_1",
      liveUrl: "https://alpha.vercel.app",
    });
    await repo.updateComponentDeployment(ALICE.id, "dep-1", "render", "backend", {
      status: "failed",
      providerResourceId: "srv-1",
      errorSummary: "Missing SECRET_KEY",
    });

    const p2 = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "22222222-2222-2222-2222-222222222222",
      name: "beta-site",
      framework: "Static HTML",
      projectType: "frontend",
    });
    await repo.createDeploymentRows(ALICE.id, p2.id, "dep-2", [
      { provider: "vercel", componentType: "frontend", status: "live" },
    ]);

    // Bob cannot write to Alice's project.
    await expect(
      repo.createDeploymentRows(BOB.id, p1.id, "evil", [{ provider: "vercel", componentType: "frontend" }]),
    ).rejects.toThrow(/ownership/i);

    const base = await startDashboardServer(repo);
    const overview = (await (
      await fetch(`${base}/api/dashboard/overview`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { totalProjects: number; liveDeployments: number; failedDeployments: number; providersUsed: string[] };
    expect(overview.totalProjects).toBe(2);
    expect(overview.liveDeployments).toBe(2);
    expect(overview.failedDeployments).toBe(1);
    expect(overview.providersUsed.sort()).toEqual(["render", "vercel"]);

    // Full-stack project with failed backend must NOT appear as live.
    const failedFilter = (await (
      await fetch(`${base}/api/dashboard/projects?status=failed`, { headers: { Authorization: "Bearer alice" } })
    ).json()) as { items: Array<{ name: string; overallStatus: string }> };
    expect(failedFilter.items.map((i) => i.name)).toEqual(["alpha-fullstack"]);
    expect(failedFilter.items[0].overallStatus).toBe("failed");

    const searchRes = (await (
      await fetch(`${base}/api/dashboard/projects?search=beta&provider=vercel`, {
        headers: { Authorization: "Bearer alice" },
      })
    ).json()) as { items: Array<{ name: string }> };
    expect(searchRes.items.map((i) => i.name)).toEqual(["beta-site"]);

    // Invalid params rejected with 400.
    expect(
      (await fetch(`${base}/api/dashboard/projects?provider=heroku`, { headers: { Authorization: "Bearer alice" } }))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${base}/api/dashboard/projects/not-a-uuid`, { headers: { Authorization: "Bearer alice" } }))
        .status,
    ).toBe(400);

    // Cross-user isolation: Bob gets 404 on Alice's project and empty list on his dashboard.
    expect(
      (await fetch(`${base}/api/dashboard/projects/${p1.id}`, { headers: { Authorization: "Bearer bob" } })).status,
    ).toBe(404);
    expect(
      (
        await (
          await fetch(`${base}/api/dashboard/projects`, { headers: { Authorization: "Bearer bob" } })
        ).json()
      ).total,
    ).toBe(0);
  });
});

describe("Deployment persistence failures and log sanitization", () => {
  it("keeps a live hosting deploy as live and sets persistenceWarning when DB write fails", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-db-fail-"));
    tempDirs.push(dataDir);
    const store = createDeploymentStore(dataDir);
    const repo = createMemoryRepo(true);

    const project = await repo.upsertProject({
      userId: ALICE.id,
      appProjectId: "33333333-3333-3333-3333-333333333333",
      name: "html-basic",
      framework: "Static HTML",
      projectType: "frontend",
    });
    const record = store.create("33333333-3333-3333-3333-333333333333", "html-basic", ALICE.id);
    await repo.createDeploymentRows(ALICE.id, project.id, record.id, [
      { provider: "vercel", componentType: "frontend", status: "queued" },
    ]);

    repo.failUpdates = true;
    const plan: Plan = {
      projectName: "html-basic",
      projectType: "static-html",
      summary: "Static site",
      platform: "vercel",
      rootDirectory: ".",
      installCommand: null,
      buildCommand: null,
      outputDirectory: ".",
      startCommand: null,
      services: [{ role: "frontend", platform: "vercel", rootDirectory: ".", installCommand: null, buildCommand: null, outputDirectory: ".", startCommand: null }],
      databaseType: null,
      requiredEnvVars: [],
      recommendation: { reasons: ["Static"], alternatives: [] },
      confidence: "high",
      evidence: [],
      warnings: [],
      supported: true,
      needsReview: false,
      analysis: { source: "rules", claudeCalls: 0, inputTokens: 0, outputTokens: 0, cached: false },
    };

    const htmlDir = path.resolve(import.meta.dirname, "../../test-projects/html-basic");
    await runDeployment(
      record.id,
      {
        projectDir: htmlDir,
        projectName: "html-basic",
        plan,
        vercel: {
          token: "vcp_fake_token",
          ownedByServer: false,
          pollMs: 1,
          fetchImpl: async (url, init) => {
            if (String(url).includes("/v13/deployments") && init?.method === "POST") {
              return new Response(JSON.stringify({ id: "dpl_ok", url: "html-basic.vercel.app", readyState: "READY" }), { status: 200 });
            }
            if (String(url).includes("/v13/deployments/dpl_ok")) {
              return new Response(JSON.stringify({ id: "dpl_ok", readyState: "READY", url: "html-basic.vercel.app" }), { status: 200 });
            }
            if (String(url).includes("/events")) {
              return new Response(JSON.stringify([]), { status: 200 });
            }
            return new Response(null, { status: 200 });
          },
        },
      },
      store,
      { userId: ALICE.id, repo, components: [{ provider: "vercel", componentType: "frontend" }] },
    );

    const saved = store.get(record.id)!;
    expect(saved.status).toBe("live");
    expect(saved.historySaved).toBe(false);
    expect(saved.persistenceWarning).toBeTruthy();
    expect(saved.persistenceWarning).not.toContain("secret");
  });

  it("sanitizes runtime logs returned by GET /api/deployments/:id", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-log-sanitize-"));
    tempDirs.push(dataDir);
    const repo = createMemoryRepo(true);
    const base = await startDashboardServer(repo, dataDir);
    const store = createDeploymentStore(dataDir);
    const record = store.create("44444444-4444-4444-4444-444444444444", "demo", ALICE.id);
    store.addLogs(record.id, [
      {
        service: "backend",
        platform: "render",
        ts: "2026-12-23T00:00:00Z",
        text: "Header Authorization: Bearer supersecret_jwt_value",
        level: "info",
      },
    ]);

    const res = await fetch(`${base}/api/deployments/${record.id}`, {
      headers: { Authorization: "Bearer alice" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logs: Array<{ text: string }> };
    expect(body.logs[0].text).not.toContain("supersecret_jwt_value");
    expect(body.logs[0].text).toContain("[REDACTED]");
  });
});
