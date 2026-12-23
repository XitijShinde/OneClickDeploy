import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { Router, type Request } from "express";
import type { DeployEvent, Deployment, Plan } from "../../shared/plan.js";
import { analyzeProject } from "../analyzer/analyze.js";
import { backendsOf, deployAll, frontendsOf, type DeployAllOptions, type Reporter } from "./deployAll.js";
import { readIntegrationConfigFromEnv, type IntegrationConfig } from "./integration.js";
import { createDeployRateLimiter, type RateLimitOptions } from "./rateLimit.js";
import { createDeploymentStore, type DeploymentStore } from "./records.js";
import type { TokenStore } from "./tokenStore.js";
import { checkUrlReachable, type ReachabilityResult } from "./vercel.js";
import { resolveVercelAuth, type VercelAuth } from "./vercelAuth.js";

// Deploying takes minutes, so the POST returns an id straight away and the work
// carries on in the background. The website follows it on the stream route.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLLOW_MS = 1_000;

type ProjectMeta = { hash: string; name: string; withheldSecretFiles: string[]; fileCount?: number };

export type DeployRouterOptions = {
  tokenStore?: TokenStore;
  getIntegrationConfig?: () => IntegrationConfig;
  rateLimit?: RateLimitOptions;
};

// Only the settings the plan asked for are accepted, so a request can't set
// anything else on the services we create.
function readEnvVars(req: Request, allowed: string[]): Record<string, string> | null {
  const raw = req.body?.env ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.includes(key) || typeof value !== "string" || value.length > 4_000) return null;
    if (value !== "") env[key] = value;
  }
  return env;
}

/** Settings the plan marks as must-set that the user left blank. */
export function missingRequiredEnv(plan: Plan, env: Record<string, string>): string[] {
  return (plan.mustSetEnvVars ?? []).filter((name) => !env[name]?.trim());
}

function ownerKeysOf(req: Request): string[] | null {
  if (!req.session) return null;
  const keys: string[] = [];
  if (req.session.vercel?.sessionKey) keys.push(req.session.vercel.sessionKey);
  if (req.session.deployOwnerId) keys.push(req.session.deployOwnerId);
  return keys;
}

async function ensureOwnerKey(req: Request): Promise<string | undefined> {
  if (!req.session) return undefined;
  if (req.session.vercel?.sessionKey) return req.session.vercel.sessionKey;
  if (!req.session.deployOwnerId) {
    req.session.deployOwnerId = crypto.randomUUID();
    await new Promise<void>((resolve) => req.session.save(() => resolve()));
  }
  return req.session.deployOwnerId;
}

function canAccessDeployment(record: Deployment, req: Request): boolean {
  const keys = ownerKeysOf(req);
  if (keys === null) return !record.ownerKey;
  if (!record.ownerKey) return false;
  return keys.includes(record.ownerKey);
}

export function createDeployRouter(
  dataDir: string,
  store: DeploymentStore = createDeploymentStore(dataDir),
  options: DeployRouterOptions = {},
): Router {
  const projectsDir = path.join(dataDir, "projects");
  const router = Router();

  const limiter = createDeployRateLimiter(options.rateLimit);

  router.post("/projects/:id/deploy", express.json({ limit: "64kb" }), limiter, async (req, res) => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const projectDir = path.join(projectsDir, id, "src");

    // The plan is worked out here, never taken from the request, because it
    // decides which commands run.
    const plan = await analyzeProject({
      projectDir,
      projectName: meta.name,
      withheldSecretFiles: meta.withheldSecretFiles,
    });

    if (!plan.supported) {
      res.status(400).json({ error: "We can't deploy every part of this project yet, so Deploy is turned off." });
      return;
    }
    if (plan.readiness?.verdict === "not_ready") {
      res.status(400).json({ error: "Fix the blockers listed in the readiness card first, then deploy." });
      return;
    }

    const envVars = readEnvVars(req, plan.requiredEnvVars);
    if (!envVars) {
      res.status(400).json({ error: "Those settings aren't ones this project asked for." });
      return;
    }
    const missing = missingRequiredEnv(plan, envVars);
    if (missing.length > 0) {
      res.status(400).json({ error: `Type a value for ${missing.slice(0, 5).join(", ")} first. The app can't start without ${missing.length === 1 ? "it" : "them"}.` });
      return;
    }

    let vercel: VercelAuth | null = null;
    if (frontendsOf(plan).length > 0) {
      const config = (options.getIntegrationConfig ?? readIntegrationConfigFromEnv)();
      const found = await resolveVercelAuth(req, options.tokenStore, config);
      vercel = found.auth;
      // A backend can still deploy alone; a website with no account can't.
      if (!vercel && (found.error || backendsOf(plan).length === 0)) {
        res.status(401).json({ error: found.error ?? "Connect your Vercel account before deploying." });
        return;
      }
    }

    const ownerKey = await ensureOwnerKey(req);
    const record = store.create(id, meta.name, ownerKey);
    res.status(202).json({ deploymentId: record.id });

    // Deliberately not awaited: the reply has already been sent.
    const cacheDir = path.join(dataDir, "cache");
    void runDeployment(record.id, { projectDir, projectName: meta.name, plan, cacheDir, envVars, vercel }, store);
  });

  router.get("/deployments", (req, res) => {
    const deployments = store
      .all()
      .filter((record) => canAccessDeployment(record, req))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, 20)
      .map((record) => ({
        id: record.id,
        projectId: record.projectId,
        projectName: record.projectName,
        status: record.status,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt,
        services: record.services.map((service) => ({
          role: service.role,
          platform: service.platform,
          url: service.url,
        })),
        ...(record.error ? { error: { message: record.error.message } } : {}),
      }));
    res.json({ deployments });
  });

  router.get("/deployments/:id", async (req, res) => {
    const record = store.get(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }
    if (!canAccessDeployment(record, req)) {
      res.status(403).json({ error: "You do not have access to this deployment." });
      return;
    }

    let reach: ReachabilityResult | null = null;
    if (req.query.checkReachable === "true" && record.status === "live") {
      const liveUrl =
        record.services.find((service) => service.role === "frontend" && service.url)?.url ??
        record.services.find((service) => service.url)?.url;
      if (liveUrl) {
        reach = await checkUrlReachable(liveUrl);
      }
    }

    res.json({
      ...(record satisfies Deployment),
      ...(reach ? { reachable: reach.reachable, protectionDetected: reach.protectionDetected } : {}),
    });
  });

  // The same record, followed live. Same event style as the analyzer's stream.
  router.get("/deployments/:id/stream", (req, res) => {
    const id = String(req.params.id);
    const initial = store.get(id);
    if (!initial) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }
    if (!canAccessDeployment(initial, req)) {
      res.status(403).json({ error: "You do not have access to this deployment." });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");

    let open = true;
    // How much of each list has been sent. Logs count from the very first
    // line, because the record drops old lines once there are many.
    const sent = { events: 0, logs: 0, stages: 0, diagnoses: 0, summaries: 0 };

    const send = (event: string, data: unknown) => {
      if (!open) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const tick = () => {
      const record = store.get(id);
      if (!record || !open) return stop();

      for (const event of record.events.slice(sent.events)) send("deploy_event", event);
      sent.events = record.events.length;

      const logs = record.logs ?? [];
      const dropped = record.logsDropped ?? 0;
      for (const line of logs.slice(Math.max(0, sent.logs - dropped))) send("log", { service: line.service, line });
      sent.logs = dropped + logs.length;

      for (const stage of (record.stages ?? []).slice(sent.stages)) send("stage", stage);
      sent.stages = record.stages?.length ?? 0;

      for (const diagnosis of (record.diagnoses ?? []).slice(sent.diagnoses)) send("diagnosis", diagnosis);
      sent.diagnoses = record.diagnoses?.length ?? 0;

      for (const summary of (record.summaries ?? []).slice(sent.summaries)) send("summary", summary);
      sent.summaries = record.summaries?.length ?? 0;

      if (record.status !== "running") {
        send("deploy_done", { status: record.status, services: record.services, error: record.error ?? null });
        stop();
      }
    };

    const timer = setInterval(tick, FOLLOW_MS);
    const stop = () => {
      clearInterval(timer);
      if (open) {
        open = false;
        res.end();
      }
    };

    req.on("close", stop);
    tick(); // Send whatever already happened, without waiting a second.
  });

  return router;
}

/** Runs one deployment, writing everything it learns into the record. */
export async function runDeployment(
  deploymentId: string,
  options: Pick<DeployAllOptions, "projectDir" | "projectName" | "plan" | "cacheDir" | "envVars" | "vercel">,
  store: DeploymentStore,
): Promise<void> {
  const onEvent = (event: DeployEvent) => store.addEvent(deploymentId, event);
  const reporter: Reporter = {
    onLogs: (lines) => store.addLogs(deploymentId, lines),
    onStage: (stage) => store.addStage(deploymentId, stage),
    onDiagnosis: (diagnosis) => store.addDiagnosis(deploymentId, diagnosis),
    onSummary: (summary) => store.addSummary(deploymentId, summary),
  };

  try {
    const result = await deployAll(options, onEvent, reporter);
    store.finish(deploymentId, { status: result.status, services: result.services, error: result.error });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The deployment stopped unexpectedly.";
    store.finish(deploymentId, { status: "failed", services: [], error: { message: message.slice(0, 600), logs: [] } });
  }
}
