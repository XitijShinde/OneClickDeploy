import fs from "node:fs";
import path from "node:path";
import express, { Router, type Request, type Response } from "express";
import type { DeployEvent, Deployment, Plan } from "../../shared/plan.js";
import { deletionCoordinator, type UserDeletionCoordinator } from "../auth/deletionLock.js";
import { createRequireAuth, type AuthMiddlewareOptions } from "../auth/middleware.js";
import { analyzeProject } from "../analyzer/analyze.js";
import { readSavedPlan } from "../analyzer/savedPlan.js";
import {
  createSupabaseHostingAccountsRepository,
  type HostingAccountsRepository,
} from "../db/hostingAccounts.js";
import {
  createSupabaseDashboardRepository,
  type CreateDeploymentComponentInput,
  type DashboardRepository,
} from "../db/repository.js";
import {
  inferFramework,
  inferProjectType,
  sanitizeSensitiveText,
} from "../db/status.js";
import { backendsOf, deployAll, frontendsOf, type ComponentUpdate, type DeployAllOptions, type Reporter } from "./deployAll.js";
import { readIntegrationConfigFromEnv, type IntegrationConfig } from "./integration.js";
import { createDeployRateLimiter, type RateLimitOptions } from "./rateLimit.js";
import { createDeploymentStore, type DeploymentStore } from "./records.js";
import { checkSiteName, validSiteName } from "./siteName.js";
import type { TokenStore } from "./tokenStore.js";
import { ProjectManagerError } from "../projects/manager.js";
import { findPreviousProject, resolveUpdate, saveFingerprint, type ProjectUpdate } from "./update.js";
import { checkUrlReachable, type ReachabilityResult } from "./vercel.js";
import { resolveVercelAuthForUser, type VercelAuth } from "./vercelAuth.js";

// Deploying takes minutes, so the POST returns an id straight away and the work
// carries on in the background. The website follows it on the stream route.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLLOW_MS = 1_000;

type ProjectMeta = {
  hash: string;
  name: string;
  withheldSecretFiles: string[];
  fileCount?: number;
  ownerUserId?: string;
};

export type DeployRouterOptions = {
  tokenStore?: TokenStore;
  getIntegrationConfig?: () => IntegrationConfig;
  rateLimit?: RateLimitOptions;
  auth?: AuthMiddlewareOptions;
  dashboardRepo?: DashboardRepository;
  hostingRepo?: HostingAccountsRepository;
  coordinator?: UserDeletionCoordinator;
};

function sanitizeEvent(event: DeployEvent): DeployEvent {
  return { ...event, detail: sanitizeSensitiveText(event.detail, [], 300) };
}

function sanitizeDiagnosis(diagnosis: NonNullable<Deployment["diagnoses"]>[number]) {
  return {
    ...diagnosis,
    headline: sanitizeSensitiveText(diagnosis.headline, [], 200),
    whatHappened: sanitizeSensitiveText(diagnosis.whatHappened, [], 600),
    fixSteps: diagnosis.fixSteps.map((step) => sanitizeSensitiveText(step, [], 300)),
    ...(diagnosis.errorLines
      ? { errorLines: diagnosis.errorLines.map((line) => sanitizeSensitiveText(line, [], 500)) }
      : {}),
    ...(diagnosis.codeFix
      ? {
          codeFix: {
            ...diagnosis.codeFix,
            before: sanitizeSensitiveText(diagnosis.codeFix.before, [], 3000),
            after: sanitizeSensitiveText(diagnosis.codeFix.after, [], 3000),
          },
        }
      : {}),
  };
}

function sanitizeSummary(summary: NonNullable<Deployment["summaries"]>[number]) {
  return { ...summary, message: sanitizeSensitiveText(summary.message, [], 300) };
}

function sanitizeError(error: NonNullable<Deployment["error"]>) {
  return {
    message: sanitizeSensitiveText(error.message, [], 600),
    ...(error.explanation ? { explanation: sanitizeSensitiveText(error.explanation, [], 1200) } : {}),
    logs: error.logs.map((line) => sanitizeSensitiveText(line, [], 500)),
  };
}

function sanitizeDeploymentForClient(record: Deployment): Deployment {
  return {
    ...record,
    events: record.events.map(sanitizeEvent),
    ...(record.logs
      ? { logs: record.logs.map((line) => ({ ...line, text: sanitizeSensitiveText(line.text, [], 500) })) }
      : {}),
    ...(record.diagnoses ? { diagnoses: record.diagnoses.map(sanitizeDiagnosis) } : {}),
    ...(record.summaries ? { summaries: record.summaries.map(sanitizeSummary) } : {}),
    ...(record.error ? { error: sanitizeError(record.error) } : {}),
    ...(record.persistenceWarning
      ? { persistenceWarning: sanitizeSensitiveText(record.persistenceWarning, [], 400) }
      : {}),
  };
}

const BAD_SITE_NAME = "Use 3 to 36 small letters, numbers and single hyphens for the site name, like my-notes-app.";

const DB_NOT_CONFIGURED_WARNING =
  "Deployment started, but dashboard history isn't configured on the server yet.";
const DB_WRITE_FAILED_WARNING =
  "Your deployment ran normally, but we couldn't save its history to the database.";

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

/** Why this plan can't be deployed, naming the first blocker, or null when it can. */
export function deployRefusal(plan: Plan): string | null {
  const blockers = (plan.readiness?.findings ?? []).filter((finding) => finding.severity === "blocker");
  if (blockers.length > 0) {
    const more = blockers.length > 1 ? ` There ${blockers.length === 2 ? "is 1 more" : `are ${blockers.length - 1} more`} to fix too.` : "";
    return `Fix this first, then deploy: ${blockers[0].title}.${more}`;
  }
  return plan.supported ? null : "We couldn't work out how to deploy this project, so Deploy is turned off.";
}

export function createDeployRouter(
  dataDir: string,
  store: DeploymentStore = createDeploymentStore(dataDir),
  options: DeployRouterOptions = {},
): Router {
  const projectsDir = path.join(dataDir, "projects");
  const router = Router();

  const requireAuth = createRequireAuth(options.auth);
  const limiter = createDeployRateLimiter(options.rateLimit);
  const dashboardRepo = options.dashboardRepo ?? createSupabaseDashboardRepository();
  const hostingRepo = options.hostingRepo ?? createSupabaseHostingAccountsRepository();
  const coordinator = options.coordinator ?? deletionCoordinator;

  /** The upload's details, or null after answering why this user can't use it. */
  const openUpload = (req: Request, res: Response): { id: string; metaPath: string; meta: ProjectMeta } | null => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "Project not found." });
      return null;
    }

    const userId = req.authUser!.id;
    const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (meta.ownerUserId && meta.ownerUserId !== userId) {
      res.status(403).json({ error: "You do not have permission to deploy this project." });
      return null;
    }
    if (!meta.ownerUserId && req.session && !req.session.uploadedProjectIds?.includes(id)) {
      res.status(403).json({ error: "We couldn't verify that you uploaded this project. Please upload the zip again." });
      return null;
    }
    return { id, metaPath, meta };
  };

  // Has this user deployed an earlier version of this upload? The website then
  // asks whether to update it; nothing is ever updated without that answer.
  router.get("/projects/:id/previous", requireAuth, async (req, res) => {
    const upload = openUpload(req, res);
    if (!upload) return;
    try {
      const projectDir = path.join(projectsDir, upload.id, "src");
      const previous = dashboardRepo.isConfigured()
        ? await findPreviousProject(dashboardRepo, dataDir, req.authUser!.id, { name: upload.meta.name, projectDir })
        : null;
      res.json({ previous });
    } catch {
      console.error("Looking for an earlier version of an upload failed.");
      res.json({ previous: null });
    }
  });

  // Is this name free? Asked while the user types, and again on Deploy.
  router.get("/site-name", requireAuth, async (req, res) => {
    const name = validSiteName(req.query.name);
    const parts = { frontend: req.query.frontend === "1", backend: req.query.backend === "1" };
    if (!name) {
      res.status(400).json({ error: BAD_SITE_NAME });
      return;
    }
    const config = (options.getIntegrationConfig ?? readIntegrationConfigFromEnv)();
    const found = parts.frontend
      ? await resolveVercelAuthForUser(req, req.authUser!.id, options.tokenStore, hostingRepo, config).catch(() => null)
      : null;
    res.json(await checkSiteName(name, parts, { vercel: found?.auth }));
  });

  router.post("/projects/:id/deploy", requireAuth, express.json({ limit: "64kb" }), limiter, async (req, res) => {
    // The account can't be deleted until this deploy has finished.
    const releaseUserOp = coordinator.tryBeginUserOperation(req.authUser!.id);
    if (!releaseUserOp) {
      res.status(409).json({ error: "Account deletion is currently in progress.", code: "account_deletion_in_progress" });
      return;
    }
    let started: StartedDeploy | undefined;
    try {
      started = await startDeploy(req, res);
    } finally {
      if (started) void started.finished.finally(releaseUserOp);
      else releaseUserOp();
    }
  });

  /** Checks the request and starts the deploy, or answers why it can't. */
  async function startDeploy(req: Request, res: Response): Promise<StartedDeploy | undefined> {
    const upload = openUpload(req, res);
    if (!upload) return;
    const { id, metaPath, meta } = upload;
    const userId = req.authUser!.id;
    const updateProjectId: unknown = req.body?.updateProjectId;
    if (updateProjectId !== undefined && (typeof updateProjectId !== "string" || !UUID.test(updateProjectId))) {
      res.status(400).json({ error: "That isn't a project we can update." });
      return;
    }

    // An update keeps its links, so a name only matters for a new project.
    const siteName = !updateProjectId && req.body?.siteName ? validSiteName(req.body.siteName) : undefined;
    if (siteName === null) {
      res.status(400).json({ error: BAD_SITE_NAME });
      return;
    }

    const projectDir = path.join(projectsDir, id, "src");

    // The plan is worked out here, never taken from the request, because it
    // decides which commands run. The one the results page showed is used again,
    // so the two can't disagree.
    const plan = readSavedPlan(path.join(projectsDir, id)) ?? await analyzeProject({
      projectDir,
      projectName: meta.name,
      withheldSecretFiles: meta.withheldSecretFiles,
    });

    const refused = deployRefusal(plan);
    if (refused) {
      res.status(400).json({ error: refused });
      return;
    }

    const envVars = readEnvVars(req, plan.requiredEnvVars);
    if (!envVars) {
      res.status(400).json({ error: "Those settings aren't ones this project asked for." });
      return;
    }
    // An update may leave settings blank: the saved ones are checked below.
    const missing = missingRequiredEnv(plan, envVars);
    const askFor = (names: string[]) =>
      res.status(400).json({ error: `Type a value for ${names.slice(0, 5).join(", ")} first. The app can't start without ${names.length === 1 ? "it" : "them"}.` });
    if (missing.length > 0 && !updateProjectId) {
      askFor(missing);
      return;
    }

    let vercel: VercelAuth | null = null;
    if (frontendsOf(plan).length > 0) {
      const config = (options.getIntegrationConfig ?? readIntegrationConfigFromEnv)();
      const found = await resolveVercelAuthForUser(
        req,
        userId,
        options.tokenStore,
        hostingRepo,
        config,
      );
      vercel = found.auth;
      // A backend can still deploy alone; a website with no account can't.
      if (!vercel && (found.error || backendsOf(plan).length === 0)) {
        res.status(found.status === "invalid" ? 403 : 401).json({
          error: found.error ?? "Connect your Vercel account before deploying.",
        });
        return;
      }

      if (req.session?.vercel && !req.session.vercelOwnerUserId && !hostingRepo.isConfigured()) {
        req.session.vercelOwnerUserId = userId;
        await new Promise<void>((resolve) => req.session.save(() => resolve()));
      }
    }

    if (siteName) {
      const check = await checkSiteName(siteName, { frontend: frontendsOf(plan).length > 0, backend: backendsOf(plan).length > 0 }, { vercel });
      if (check.free === false) {
        res.status(409).json({ error: check.problem });
        return;
      }
    }

    let update: ProjectUpdate | null = null;
    if (updateProjectId) {
      try {
        update = await resolveUpdate(dashboardRepo, userId, updateProjectId, plan, vercel);
      } catch (error) {
        const known = error instanceof ProjectManagerError;
        if (!known) console.error("Preparing a project update failed.");
        res.status(known ? error.status : 502).json({
          error: sanitizeSensitiveText(error instanceof Error ? error.message : "We couldn't prepare the update. Try again.", [], 400),
        });
        return;
      }
      const stillMissing = missing.filter((name) => !update!.savedNames.has(name));
      if (stillMissing.length > 0) {
        askFor(stillMissing);
        return;
      }
      if (!(await dashboardRepo.tryAcquireOperationLock?.(userId, update.project.id, "redeploy").catch(() => false))) {
        res.status(409).json({ error: "This project is already being updated. Wait for that to finish, then try again." });
        return;
      }
    }
    const projectName = update?.project.name ?? meta.name;

    if (!meta.ownerUserId) {
      meta.ownerUserId = userId;
      fs.writeFileSync(metaPath, JSON.stringify(meta));
    }

    const record = store.create(id, projectName, userId);

    // Build initial dashboard component rows (Vercel and/or Render) for this deploy.
    const components: CreateDeploymentComponentInput[] = [
      ...backendsOf(plan).map(() => ({ provider: "render" as const, componentType: "backend" as const, status: "queued" as const })),
      ...(frontendsOf(plan).length > 0 && vercel
        ? [{ provider: "vercel" as const, componentType: "frontend" as const, status: "queued" as const }]
        : []),
    ];

    let initialHistorySaved = false;
    let initialWarning: string | undefined;
    if (!dashboardRepo.isConfigured()) {
      initialWarning = DB_NOT_CONFIGURED_WARNING;
    } else if (components.length > 0) {
      try {
        const project = await dashboardRepo.upsertProject({
          userId,
          appProjectId: update?.project.appProjectId ?? id,
          name: projectName,
          framework: inferFramework(plan),
          projectType: inferProjectType(plan.services),
        });
        await dashboardRepo.createDeploymentRows(userId, project.id, record.id, components);
        initialHistorySaved = true;
        try {
          saveFingerprint(dataDir, project.id, projectDir);
        } catch {
          console.error("Saving the project's fingerprint failed, so only its name can match later.");
        }
      } catch {
        console.error("Dashboard persistence failed while starting deployment.");
        initialWarning = DB_WRITE_FAILED_WARNING;
      }
    }

    store.setPersistence(record.id, {
      historySaved: initialHistorySaved,
      ...(initialWarning ? { persistenceWarning: initialWarning } : {}),
    });

    res.status(202).json({
      deploymentId: record.id,
      historySaved: initialHistorySaved,
      ...(initialWarning ? { persistenceWarning: initialWarning } : {}),
    });

    // Deliberately not awaited: the reply has already been sent.
    const cacheDir = path.join(dataDir, "cache");
    const finished = runDeployment(
      record.id,
      { projectDir, projectName, plan, cacheDir, envVars: { ...update?.keptEnv, ...envVars }, vercel, target: update?.target, ...(siteName ? { siteName } : {}) },
      store,
      initialHistorySaved ? { userId, repo: dashboardRepo, components, hostingRepo } : undefined,
      coordinator,
    ).finally(() => {
      if (update) void dashboardRepo.releaseOperationLock?.(userId, update.project.id, "redeploy").catch(() => {});
    });
    return { finished };
  }

  // The signed-in user's own deployments, newest first, without the logs.
  router.get("/deployments", requireAuth, (req, res) => {
    const deployments = store
      .all()
      .filter((record) => record.userId === req.authUser!.id)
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

  router.get("/deployments/:id", requireAuth, async (req, res) => {
    const record = store.get(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }
    if (!record.userId || record.userId !== req.authUser!.id) {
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
      ...(sanitizeDeploymentForClient(record) satisfies Deployment),
      ...(reach ? { reachable: reach.reachable, protectionDetected: reach.protectionDetected } : {}),
    });
  });

  // The same record, followed live. Same event style as the analyzer's stream.
  router.get("/deployments/:id/stream", requireAuth, (req, res) => {
    const id = String(req.params.id);
    const initial = store.get(id);
    if (!initial) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }
    if (!initial.userId || initial.userId !== req.authUser!.id) {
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

      for (const event of record.events.slice(sent.events)) send("deploy_event", sanitizeEvent(event));
      sent.events = record.events.length;

      const logs = record.logs ?? [];
      const dropped = record.logsDropped ?? 0;
      for (const line of logs.slice(Math.max(0, sent.logs - dropped))) {
        send("log", {
          service: line.service,
          line: { ...line, text: sanitizeSensitiveText(line.text, [], 500) },
        });
      }
      sent.logs = dropped + logs.length;

      for (const stage of (record.stages ?? []).slice(sent.stages)) send("stage", stage);
      sent.stages = record.stages?.length ?? 0;

      for (const diagnosis of (record.diagnoses ?? []).slice(sent.diagnoses)) {
        send("diagnosis", sanitizeDiagnosis(diagnosis));
      }
      sent.diagnoses = record.diagnoses?.length ?? 0;

      for (const summary of (record.summaries ?? []).slice(sent.summaries)) {
        send("summary", sanitizeSummary(summary));
      }
      sent.summaries = record.summaries?.length ?? 0;

      if (record.status !== "running") {
        send("deploy_done", {
          status: record.status,
          services: record.services,
          error: record.error ? sanitizeError(record.error) : null,
          ...(record.historySaved !== undefined ? { historySaved: record.historySaved } : {}),
          ...(record.persistenceWarning
            ? { persistenceWarning: sanitizeSensitiveText(record.persistenceWarning, [], 400) }
            : {}),
        });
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

// Wrapped in an object so that awaiting startDeploy doesn't wait for the deploy.
type StartedDeploy = { finished: Promise<void> };

type PersistenceContext = {
  userId: string;
  repo: DashboardRepository;
  components: CreateDeploymentComponentInput[];
  hostingRepo?: HostingAccountsRepository;
};

const VERCEL_CREDENTIAL_FAILURE =
  /rejected your credentials|sign-in is no longer valid|invalid token|unauthorized|401|403|denied access/i;

/** Runs one deployment, writing everything it learns into the record and Supabase. */
export async function runDeployment(
  deploymentId: string,
  options: Pick<DeployAllOptions, "projectDir" | "projectName" | "plan" | "cacheDir" | "envVars" | "vercel" | "target" | "siteName">,
  store: DeploymentStore,
  persistence?: PersistenceContext,
  coordinator: UserDeletionCoordinator = deletionCoordinator,
): Promise<void> {
  const extraSecrets = [
    ...Object.values(options.envVars ?? {}),
    ...(options.vercel?.token ? [options.vercel.token] : []),
    process.env.RENDER_API_KEY ?? "",
    process.env.GITHUB_TOKEN ?? "",
  ].filter(Boolean);
  const cleanText = (text: string, maxLen = 600) => sanitizeSensitiveText(text, extraSecrets, maxLen);
  const finalized = new Set<string>();
  let persistenceOk = Boolean(persistence);
  let persistenceWarning: string | undefined;
  let queue: Promise<void> = Promise.resolve();

  const enqueueUpdate = (update: ComponentUpdate) => {
    if (!persistence || coordinator.isUserDeletingOrDeleted(persistence.userId)) return;
    if (update.status === "live" || update.status === "failed" || update.status === "cancelled") {
      finalized.add(`${update.provider}:${update.componentType}`);
    }
    queue = queue.then(async () => {
      if (coordinator.isUserDeletingOrDeleted(persistence.userId)) return;
      try {
        await persistence.repo.updateComponentDeployment(
          persistence.userId,
          deploymentId,
          update.provider,
          update.componentType,
          {
            status: update.status,
            providerDeploymentId: update.providerDeploymentId,
            providerResourceId: update.providerResourceId,
            vercelProjectId: update.vercelProjectId,
            teamId: update.teamId,
            hostingAccountId: update.hostingAccountId,
            providerAccountId: update.providerAccountId,
            liveUrl: update.liveUrl,
            errorSummary: update.errorSummary,
            completedAt: update.completedAt,
            extraSecrets,
          },
        );
        if (
          persistence.hostingRepo?.isConfigured() &&
          update.provider === "vercel" &&
          update.status === "failed" &&
          update.errorSummary &&
          VERCEL_CREDENTIAL_FAILURE.test(update.errorSummary)
        ) {
          await persistence.hostingRepo
            .markStatus(
              persistence.userId,
              "vercel",
              "invalid",
              "Your Vercel credentials expired or were revoked. Please reconnect Vercel.",
            )
            .catch(() => {});
        }
      } catch {
        console.error("Dashboard persistence update failed.");
        persistenceOk = false;
        persistenceWarning = DB_WRITE_FAILED_WARNING;
      }
    });
  };

  const finalizeRemaining = (fallbackError: string) => {
    if (!persistence) return;
    for (const component of persistence.components) {
      const key = `${component.provider}:${component.componentType}`;
      if (!finalized.has(key)) {
        enqueueUpdate({
          provider: component.provider,
          componentType: component.componentType,
          status: "failed",
          errorSummary: fallbackError,
          completedAt: new Date().toISOString(),
        });
      }
    }
  };

  const onEvent = (event: DeployEvent) =>
    store.addEvent(deploymentId, { ...event, detail: cleanText(event.detail, 300) });
  const reporter: Reporter = {
    onLogs: (lines) =>
      store.addLogs(
        deploymentId,
        lines.map((line) => ({ ...line, text: cleanText(line.text, 500) })),
      ),
    onStage: (stage) => store.addStage(deploymentId, stage),
    onDiagnosis: (diagnosis) => store.addDiagnosis(deploymentId, sanitizeDiagnosis(diagnosis)),
    onSummary: (summary) => store.addSummary(deploymentId, sanitizeSummary(summary)),
    onComponentUpdate: enqueueUpdate,
  };

  try {
    const result = await deployAll(options, onEvent, reporter);
    finalizeRemaining(result.error?.message ?? "Deployment ended before this component completed.");
    await queue;
    const persistenceFields = persistence
      ? {
          historySaved: persistenceOk,
          ...(persistenceOk ? {} : { persistenceWarning: persistenceWarning ?? DB_WRITE_FAILED_WARNING }),
        }
      : {};
    // Note: DB persistence failures NEVER turn a live hosting deployment into failed.
    store.finish(deploymentId, {
      status: result.status,
      services: result.services,
      ...(result.error ? { error: sanitizeError(result.error) } : {}),
      ...persistenceFields,
    });
  } catch (error) {
    const message = cleanText(error instanceof Error ? error.message : "The deployment stopped unexpectedly.", 600);
    finalizeRemaining(message);
    await queue;
    const persistenceFields = persistence
      ? {
          historySaved: persistenceOk,
          ...(persistenceOk ? {} : { persistenceWarning: persistenceWarning ?? DB_WRITE_FAILED_WARNING }),
        }
      : {};
    store.finish(deploymentId, {
      status: "failed",
      services: [],
      error: { message, logs: [] },
      ...persistenceFields,
    });
  }
}
