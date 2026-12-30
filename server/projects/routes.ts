import express, { Router } from "express";
import type { UserDeletionCoordinator } from "../auth/deletionLock.js";
import { createRequireAuth, type AuthMiddlewareOptions } from "../auth/middleware.js";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import type { DashboardRepository } from "../db/repository.js";
import type { FetchLike } from "../deploy/github.js";
import { readIntegrationConfigFromEnv, type IntegrationConfig } from "../deploy/integration.js";
import { createDeployRateLimiter, type RateLimitOptions } from "../deploy/rateLimit.js";
import type { DeploymentStore } from "../deploy/records.js";
import { createProjectManager, ProjectManagerError } from "./manager.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ProjectsRouterOptions = {
  repo: DashboardRepository;
  hostingRepo: HostingAccountsRepository;
  store: DeploymentStore;
  auth?: AuthMiddlewareOptions;
  getIntegrationConfig?: () => IntegrationConfig;
  fetchImpl?: FetchLike;
  rateLimit?: RateLimitOptions;
  managementRateLimit?: RateLimitOptions;
  syncRateLimit?: RateLimitOptions;
  pollMs?: number;
  redeployTimeoutMs?: number;
  coordinator?: UserDeletionCoordinator;
};

function sendError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof ProjectManagerError) {
    if (err.retryAfterSec) res.setHeader("Retry-After", String(err.retryAfterSec));
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.requiresReupload ? { requiresReupload: true } : {}),
      ...(err.reconnectRequired ? { reconnectRequired: true } : {}),
      ...(err.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}),
      ...(err.deploymentId ? { deploymentId: err.deploymentId } : {}),
      ...(err.recordId ? { recordId: err.recordId } : {}),
      ...(err.providerDeploymentId ? { providerDeploymentId: err.providerDeploymentId } : {}),
      ...(err.outcomeUnknown ? { outcomeUnknown: true } : {}),
    });
    return;
  }
  const message = err instanceof Error && err.message.includes("migration 003")
    ? err.message
    : fallback;
  res.status(message.includes("migration 003") ? 503 : 500).json({ error: message });
}

export function createProjectsRouter(options: ProjectsRouterOptions) {
  const manager = createProjectManager({
    repo: options.repo,
    hostingRepo: options.hostingRepo,
    store: options.store,
    getIntegrationConfig: options.getIntegrationConfig ?? readIntegrationConfigFromEnv,
    fetchImpl: options.fetchImpl,
    pollMs: options.pollMs,
    redeployTimeoutMs: options.redeployTimeoutMs,
    coordinator: options.coordinator,
  });

  const requireAuth = createRequireAuth(options.auth);
  const perUserKey = (req: express.Request) => req.authUser?.id ?? req.ip ?? "anonymous";
  const deployLimiter = createDeployRateLimiter({
    maxRequests: 10,
    windowMs: 15 * 60_000,
    keyFn: perUserKey,
    ...options.rateLimit,
  });
  const deleteLimiter = createDeployRateLimiter({
    maxRequests: 10,
    windowMs: 15 * 60_000,
    keyFn: perUserKey,
    ...options.rateLimit,
  });
  const managementLimiter = createDeployRateLimiter({
    maxRequests: 30,
    windowMs: 15 * 60_000,
    keyFn: perUserKey,
    ...options.managementRateLimit,
  });
  const syncLimiter = createDeployRateLimiter({
    maxRequests: 20,
    windowMs: 15 * 60_000,
    keyFn: perUserKey,
    ...options.syncRateLimit,
  });
  const router = Router();
  const json = express.json({ limit: "16kb" });

  // Rename inside OneClickDeploy only (never touches Vercel).
  router.patch("/projects/:projectId", requireAuth, managementLimiter, json, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }
    try {
      const project = await manager.renameProject(req.authUser!.id, projectId, req.body?.name);
      res.json({ project });
    } catch (err) {
      sendError(res, err, "Could not rename project.");
    }
  });

  // Archive from dashboard (hosted website untouched, history preserved).
  router.post("/projects/:projectId/archive", requireAuth, managementLimiter, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }
    try {
      const project = await manager.archiveProject(req.authUser!.id, projectId);
      res.json({ project });
    } catch (err) {
      sendError(res, err, "Could not archive project.");
    }
  });

  // Restore an archived project back to the active dashboard.
  router.post("/projects/:projectId/restore", requireAuth, managementLimiter, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }
    try {
      const project = await manager.restoreProject(req.authUser!.id, projectId);
      res.json({ project });
    } catch (err) {
      sendError(res, err, "Could not restore project.");
    }
  });

  // Trigger native Vercel redeployment from trusted database deployment records.
  router.post("/projects/:projectId/redeploy", requireAuth, deployLimiter, json, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }
    const rawSource = typeof req.body?.sourceDeploymentId === "string" ? req.body.sourceDeploymentId.trim() : "";
    if (rawSource && !UUID.test(rawSource)) {
      res.status(400).json({ error: "Invalid source deployment identifier." });
      return;
    }
    const headerKey = req.headers["idempotency-key"];
    const idempotencyKey =
      typeof req.body?.idempotencyKey === "string" && req.body.idempotencyKey.trim()
        ? req.body.idempotencyKey.trim()
        : typeof headerKey === "string" && headerKey.trim()
          ? headerKey.trim()
          : undefined;

    try {
      const { result } = await manager.startVercelRedeploy(req.authUser!.id, projectId, {
        sourceDeploymentId: rawSource || undefined,
        idempotencyKey,
      });
      res.status(result.deduped ? 200 : 202).json(result);
    } catch (err) {
      sendError(res, err, "Could not start Vercel redeployment.");
    }
  });

  // Destructive delete of the hosted Vercel project (never deletes Render backends).
  router.delete("/projects/:projectId/vercel", requireAuth, deleteLimiter, json, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }
    try {
      const result = await manager.deleteVercelProject(req.authUser!.id, projectId, req.body?.confirmName);
      res.json(result);
    } catch (err) {
      sendError(res, err, "Could not delete the hosted Vercel project.");
    }
  });

  // Manual status refresh for one project.
  router.post("/projects/:projectId/sync", requireAuth, syncLimiter, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }
    try {
      const result = await manager.syncProjectStatus(req.authUser!.id, projectId);
      if (result.outcome === "rate_limited" && result.retryAfterSec) {
        res.setHeader("Retry-After", String(result.retryAfterSec));
        res.status(429).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      sendError(res, err, "Could not refresh project status from Vercel.");
    }
  });

  // Controlled batch sync for the authenticated user's dashboard projects.
  router.post("/dashboard/sync", requireAuth, syncLimiter, json, async (req, res) => {
    const mode = req.body?.mode === "auto" ? "auto" : "manual";
    try {
      const result = await manager.syncUserProjects(req.authUser!.id, { mode });
      res.status(result.rateLimited ? 429 : 200).json(result);
    } catch (err) {
      sendError(res, err, "Could not refresh deployment statuses.");
    }
  });

  return { router, manager };
}
