import type { AiProvider } from "../analyzer/ai/index.js";
import { deletionCoordinator, type UserDeletionCoordinator } from "../auth/deletionLock.js";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import type {
  ComponentDeploymentRecord,
  DashboardRepository,
  ProjectRecord,
} from "../db/repository.js";
import { isTerminalStatus, mapVercelStatus, sanitizeSensitiveText } from "../db/status.js";
import type { FetchLike } from "../deploy/github.js";
import type { IntegrationConfig } from "../deploy/integration.js";
import { diagnoseFailure } from "../deploy/logs/diagnose.js";
import { createLogSession } from "../deploy/logs/session.js";
import { followVercelEvents } from "../deploy/logs/vercel.js";
import type { DeploymentStore } from "../deploy/records.js";
import {
  VercelApiError,
  checkUrlReachable,
  deleteProject,
  getDeployment,
  getProject,
  redeployDeployment,
} from "../deploy/vercel.js";
import { resolvePersistentVercelAuth, type VercelAuth } from "../deploy/vercelAuth.js";

const REDEPLOY_TIMEOUT_MS = 10 * 60_000;
const REDEPLOY_POLL_MS = 3_000;
const MANUAL_SYNC_COOLDOWN_MS = 5_000;
const AUTO_SYNC_COOLDOWN_MS = 30_000;
const MAX_DEPLOYMENTS_PER_SYNC = 3;
const STARTUP_RECOVERY_AGE_MS = 2 * 60_000;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export class ProjectManagerError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requiresReupload?: boolean;
  readonly reconnectRequired?: boolean;
  readonly retryAfterSec?: number;
  readonly deploymentId?: string;
  readonly recordId?: string;
  readonly providerDeploymentId?: string;
  readonly outcomeUnknown?: boolean;

  constructor(
    message: string,
    status: number,
    code: string,
    extra: {
      requiresReupload?: boolean;
      reconnectRequired?: boolean;
      retryAfterSec?: number;
      deploymentId?: string;
      recordId?: string;
      providerDeploymentId?: string;
      outcomeUnknown?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "ProjectManagerError";
    this.status = status;
    this.code = code;
    this.requiresReupload = extra.requiresReupload;
    this.reconnectRequired = extra.reconnectRequired;
    this.retryAfterSec = extra.retryAfterSec;
    this.deploymentId = extra.deploymentId;
    this.recordId = extra.recordId;
    this.providerDeploymentId = extra.providerDeploymentId;
    this.outcomeUnknown = extra.outcomeUnknown;
  }
}

export type ProjectManagerDeps = {
  repo: DashboardRepository;
  hostingRepo: HostingAccountsRepository;
  store: DeploymentStore;
  getIntegrationConfig: () => IntegrationConfig;
  fetchImpl?: FetchLike;
  aiProvider?: AiProvider | null;
  pollMs?: number;
  redeployTimeoutMs?: number;
  now?: () => number;
  coordinator?: UserDeletionCoordinator;
};

export type SyncProjectResult = {
  projectId: string;
  outcome: "synced" | "deleted" | "reconnect_required" | "rate_limited" | "transient_error" | "skipped";
  providerState: ProjectRecord["providerState"];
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

export type RedeployStartResult = {
  deploymentId: string;
  recordId: string;
  providerDeploymentId: string | null;
  status: string;
  deduped: boolean;
  persistenceWarning?: string;
};

export type DeleteVercelResult = {
  ok: true;
  alreadyDeleted: boolean;
  project: ProjectRecord;
  message: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isAuthError(err: unknown): boolean {
  return err instanceof VercelApiError && (err.status === 401 || err.status === 403 || err.code === "forbidden" || err.code === "unauthorized");
}

function isNotFoundError(err: unknown): boolean {
  return (
    err instanceof VercelApiError &&
    (err.status === 404 || err.code === "project_not_found" || err.code === "deployment_not_found")
  );
}

function isRateLimitError(err: unknown): boolean {
  return err instanceof VercelApiError && (err.status === 429 || err.code === "rate_limited" || err.code === "too_many_requests");
}

function isSourceUnavailableError(err: unknown): boolean {
  if (!(err instanceof VercelApiError)) return false;
  if (isNotFoundError(err)) return true;
  const msg = err.message.toLowerCase();
  return (
    err.status === 400 &&
    (msg.includes("cannot be redeployed") ||
      msg.includes("source") ||
      msg.includes("files") ||
      msg.includes("no longer available") ||
      msg.includes("missing") ||
      msg.includes("not found"))
  );
}

function vercelDeploymentsOf(deployments: ComponentDeploymentRecord[]): ComponentDeploymentRecord[] {
  return deployments
    .filter((d) => d.provider === "vercel" && d.componentType === "frontend")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function resolveTrustedProjectIdentifier(
  project: ProjectRecord,
  vercelDeployments: ComponentDeploymentRecord[],
): { stableId: string | null; fallbackName: string | null } {
  const stableId =
    project.vercelProjectId ??
    vercelDeployments.find((d) => d.vercelProjectId)?.vercelProjectId ??
    null;
  const fallbackName =
    project.vercelProjectName ??
    vercelDeployments.find((d) => d.providerResourceId)?.providerResourceId ??
    null;
  return { stableId, fallbackName };
}

function isAmbiguousProviderError(err: unknown): boolean {
  if (!(err instanceof VercelApiError)) return true; // Network disconnect / reset
  return err.status >= 500 || err.code === "timeout";
}

export function assertAccountMatchesProject(
  auth: VercelAuth,
  project: ProjectRecord,
  sourceDeployment?: ComponentDeploymentRecord,
): void {
  const expectedTeamId = project.vercelTeamId ?? sourceDeployment?.teamId ?? null;
  const connectedTeamId = auth.teamId ?? null;
  const connectedOwnerId = auth.teamId ?? auth.providerAccountId ?? null;
  if (expectedTeamId !== null && expectedTeamId !== connectedTeamId) {
    throw new ProjectManagerError(
      "Your currently connected Vercel account/team does not match the team that owns this project. Reconnect the original Vercel team in Connected Accounts.",
      409,
      "team_mismatch",
      { reconnectRequired: true },
    );
  }
  // Support legacy team projects where vercel_team_id is NULL but
  // vercel_provider_account_id holds the team ID (matching connectedTeamId).
  if (
    expectedTeamId === null &&
    connectedTeamId !== null &&
    project.vercelProviderAccountId !== connectedTeamId &&
    (project.vercelHostingAccountId || project.vercelProviderAccountId)
  ) {
    throw new ProjectManagerError(
      project.vercelProviderAccountId?.startsWith("team_")
        ? "Your currently connected Vercel team does not match the team that owns this project. Reconnect the original Vercel team in Connected Accounts."
        : "This project was deployed to a personal Vercel account, but a team is currently connected. Reconnect the original Vercel account.",
      409,
      "team_mismatch",
      { reconnectRequired: true },
    );
  }
  // M2: Protect against swapping Personal Vercel Account A -> Personal Vercel Account B
  // where both rows share team_id = NULL and the reused hosting_accounts.id UUID.
  // For team-scoped connections, auth.teamId identifies the owner account.
  if (project.vercelProviderAccountId) {
    if (!connectedOwnerId) {
      throw new ProjectManagerError(
        "Could not verify that the currently connected Vercel account matches the project owner. Reconnect Vercel in Connected Accounts.",
        409,
        "account_identity_unverified",
        { reconnectRequired: true },
      );
    }
    if (project.vercelProviderAccountId !== connectedOwnerId) {
      throw new ProjectManagerError(
        "Your currently connected Vercel account does not match the account that deployed this project. Reconnect the original Vercel account in Connected Accounts.",
        409,
        "account_mismatch",
        { reconnectRequired: true },
      );
    }
  }
}

function verifyProjectOwnerAccountId(infoAccountId: string | null, auth: VercelAuth): boolean {
  if (!infoAccountId) return true;
  const expected = auth.teamId ?? auth.providerAccountId ?? null;
  if (!expected) return true;
  return infoAccountId === expected;
}

async function resolveUserVercelAuth(
  userId: string,
  deps: ProjectManagerDeps,
): Promise<VercelAuth> {
  if (!deps.hostingRepo.isConfigured()) {
    throw new ProjectManagerError(
      "Persistent Vercel account storage is not configured on the server.",
      503,
      "storage_unavailable",
    );
  }
  const result = await resolvePersistentVercelAuth(
    userId,
    deps.hostingRepo,
    deps.getIntegrationConfig(),
    deps.fetchImpl as typeof fetch | undefined,
  );
  if (!result.auth) {
    throw new ProjectManagerError(
      result.error ?? "Connect your Vercel account in Connected Accounts before continuing.",
      result.status === "invalid" ? 403 : 401,
      result.status ?? "disconnected",
      { reconnectRequired: true },
    );
  }
  return result.auth;
}

export function createProjectManager(deps: ProjectManagerDeps) {
  const now = deps.now ?? Date.now;
  const coordinator = deps.coordinator ?? deletionCoordinator;
  const inFlightProjectSync = new Map<string, Promise<SyncProjectResult>>();
  const lastSyncByUser = new Map<string, number>();
  const backoffUntilByUser = new Map<string, number>();

  function beginUserOp(userId: string): () => void {
    const release = coordinator.tryBeginUserOperation(userId);
    if (!release) {
      throw new ProjectManagerError(
        "Account deletion is currently in progress.",
        409,
        "account_deletion_in_progress",
      );
    }
    return release;
  }

  async function markInvalidAuth(userId: string): Promise<void> {
    await deps.hostingRepo
      .markStatus(
        userId,
        "vercel",
        "invalid",
        "Your Vercel credentials expired or were revoked. Please reconnect Vercel.",
      )
      .catch(() => {});
  }

  async function ensureProjectWithDeployments(userId: string, projectId: string) {
    if (!deps.repo.isConfigured()) {
      throw new ProjectManagerError("Dashboard database is not configured on the server.", 503, "db_unavailable");
    }
    const found = await deps.repo.getProjectWithDeployments?.(userId, projectId);
    if (!found) {
      throw new ProjectManagerError("Project not found.", 404, "not_found");
    }
    return found;
  }

  // ---------------------------------------------------------------------------
  // Phase 3C: Rename / Archive / Restore (local OneClickDeploy metadata only)
  // ---------------------------------------------------------------------------
  async function renameProject(userId: string, projectId: string, rawName: unknown): Promise<ProjectRecord> {
    const release = beginUserOp(userId);
    try {
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (name.length < 1 || name.length > 120) {
        throw new ProjectManagerError("Project name must be between 1 and 120 characters.", 400, "invalid_name");
      }
      await ensureProjectWithDeployments(userId, projectId);
      const updated = await deps.repo.updateProjectMetadata?.(userId, projectId, { name });
      if (!updated) throw new ProjectManagerError("Project not found.", 404, "not_found");
      await deps.repo.recordOperation?.({
        userId,
        projectId,
        provider: "vercel",
        operation: "rename",
        status: "succeeded",
        detail: `Renamed project to "${name}".`,
      });
      return updated;
    } finally {
      release();
    }
  }

  async function archiveProject(userId: string, projectId: string): Promise<ProjectRecord> {
    const release = beginUserOp(userId);
    try {
      const { project } = await ensureProjectWithDeployments(userId, projectId);
      if (project.archivedAt) return project;
      const updated = await deps.repo.updateProjectMetadata?.(userId, projectId, {
        archivedAt: new Date(now()).toISOString(),
      });
      if (!updated) throw new ProjectManagerError("Project not found.", 404, "not_found");
      await deps.repo.recordOperation?.({
        userId,
        projectId,
        provider: "vercel",
        operation: "archive",
        status: "succeeded",
        detail: "Archived from dashboard without affecting hosted websites.",
      });
      return updated;
    } finally {
      release();
    }
  }

  async function restoreProject(userId: string, projectId: string): Promise<ProjectRecord> {
    const release = beginUserOp(userId);
    try {
      const { project } = await ensureProjectWithDeployments(userId, projectId);
      if (!project.archivedAt) return project;
      const updated = await deps.repo.updateProjectMetadata?.(userId, projectId, {
        archivedAt: null,
      });
      if (!updated) throw new ProjectManagerError("Project not found.", 404, "not_found");
      await deps.repo.recordOperation?.({
        userId,
        projectId,
        provider: "vercel",
        operation: "restore",
        status: "succeeded",
        detail: "Restored project to active dashboard.",
      });
      return updated;
    } finally {
      release();
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 3B: Vercel Redeployment (native POST /v13/deployments with deploymentId)
  // ---------------------------------------------------------------------------
  async function watchRedeploy(params: {
    userId: string;
    project: ProjectRecord;
    runtimeId: string;
    dbDeploymentId: string;
    providerDeploymentId: string;
    providerProjectName: string | null;
    auth: VercelAuth;
    operationId: string | null;
    releaseUserOp?: () => void;
  }): Promise<void> {
    const { userId, project, runtimeId, dbDeploymentId, providerDeploymentId, providerProjectName, auth, operationId, releaseUserOp } = params;
    const startedAt = now();
    const extraSecrets = [auth.token];
    const clean = (text: string, maxLen = 500) => sanitizeSensitiveText(text, extraSecrets, maxLen);

    const logs = createLogSession({
      service: "frontend",
      platform: "vercel",
      envValues: extraSecrets,
      onLogs: (lines) =>
        deps.store.addLogs(
          runtimeId,
          lines.map((line) => ({ ...line, text: clean(line.text, 500) })),
        ),
      onStage: (stage) => deps.store.addStage(runtimeId, stage),
    });

    deps.store.addEvent(runtimeId, {
      role: "frontend",
      platform: "vercel",
      stage: "building",
      status: "running",
      detail: "Waiting for Vercel to rebuild the existing deployment",
    });
    logs.stage("code", "Queued redeployment on Vercel");

    const follower = followVercelEvents(providerDeploymentId, new Date(0), (raw) => logs.add(raw), {
      token: auth.token,
      teamId: auth.teamId,
      fetchImpl: deps.fetchImpl,
      intervalMs: deps.pollMs,
    });

    let lastStatus: "queued" | "building" | "deploying" | "live" | "failed" | "cancelled" = "queued";
    try {
      const deadline = now() + (deps.redeployTimeoutMs ?? REDEPLOY_TIMEOUT_MS);
      let failedChecks = 0;
      let finished: Awaited<ReturnType<typeof getDeployment>> | null = null;

      while (now() < deadline) {
        try {
          const current = await getDeployment(auth.token, providerDeploymentId, auth.teamId, deps.fetchImpl);
          failedChecks = 0;
          const mapped = mapVercelStatus(current.readyState ?? current.status);
          if (mapped !== lastStatus && !isTerminalStatus(mapped)) {
            lastStatus = mapped;
            await deps.repo.updateDeploymentById?.(userId, dbDeploymentId, {
              status: mapped,
              providerDeploymentId,
              lastSyncedAt: new Date(now()).toISOString(),
              ...(current.projectId ? { vercelProjectId: current.projectId } : {}),
            });
          }
          if (current.status === "ready" || current.status === "error") {
            finished = current;
            break;
          }
        } catch (err) {
          if (isAuthError(err)) {
            await markInvalidAuth(userId);
            throw err;
          }
          if (++failedChecks >= 5) throw err;
        }
        await sleep(deps.pollMs ?? REDEPLOY_POLL_MS);
      }

      await follower.stop();

      const completedAt = new Date(now()).toISOString();
      if (!finished) {
        const message = "The Vercel redeployment didn't finish in ten minutes.";
        if (!coordinator.isUserDeletingOrDeleted(userId)) {
          await deps.repo.updateDeploymentById?.(userId, dbDeploymentId, {
            status: "failed",
            errorSummary: message,
            completedAt,
            extraSecrets,
          });
          if (operationId) await deps.repo.updateOperation?.(operationId, "failed", message);
          deps.store.addEvent(runtimeId, { role: "frontend", platform: "vercel", stage: "failed", status: "failed", detail: message });
          deps.store.finish(runtimeId, { status: "failed", services: [], error: { message, logs: [] }, historySaved: true });
        }
        return;
      }

      const finalStatus = mapVercelStatus(finished.readyState ?? finished.status);
      if (finalStatus !== "live") {
        const rawErr = finished.error ?? (finalStatus === "cancelled" ? "Redeployment was cancelled on Vercel." : "Redeployment failed on Vercel.");
        if (rawErr) logs.add([{ id: "vercel-redeploy-err", ts: "", text: rawErr, level: "error" }]);

        // Reuse the existing diagnosis helper without fabricating logs.
        const diagPlan = {
          projectName: project.name,
          projectType: "static-html" as const,
          summary: project.name,
          platform: "vercel" as const,
          rootDirectory: ".",
          installCommand: null,
          buildCommand: null,
          outputDirectory: null,
          startCommand: null,
          services: [],
          databaseType: null,
          requiredEnvVars: [],
          recommendation: { reasons: [], alternatives: [] },
          confidence: "low" as const,
          evidence: [],
          warnings: [],
          supported: true,
          needsReview: false,
          analysis: { source: "rules" as const, claudeCalls: 0, inputTokens: 0, outputTokens: 0, cached: false },
        };

        let headline = clean(rawErr, 200);
        let explanation = clean(rawErr, 600);
        let errorLines: string[] = [];
        if (logs.texts().length > 0) {
          try {
            // H1: Logs-only mode — NEVER scan host filesystem or read source files on redeploy.
            const diagnosis = await diagnoseFailure({
              service: "frontend",
              lines: logs.texts(),
              plan: diagPlan,
              rootDirectory: ".",
              skipSourceSnippets: true,
              provider: deps.aiProvider,
              extraSecrets,
            });
            deps.store.addDiagnosis(runtimeId, diagnosis);
            headline = clean(diagnosis.headline, 200);
            explanation = clean(diagnosis.whatHappened, 600);
            errorLines = (diagnosis.errorLines ?? []).map((l) => clean(l, 500));
          } catch {
            // Fall back to sanitized Vercel error message.
          }
        }

        if (coordinator.isUserDeletingOrDeleted(userId)) return;
        await deps.repo.updateDeploymentById?.(userId, dbDeploymentId, {
          status: finalStatus,
          providerDeploymentId,
          errorSummary: headline,
          completedAt,
          lastSyncedAt: completedAt,
          ...(finished.projectId ? { vercelProjectId: finished.projectId } : {}),
          extraSecrets,
        });
        if (operationId) await deps.repo.updateOperation?.(operationId, "failed", headline);
        deps.store.addEvent(runtimeId, { role: "frontend", platform: "vercel", stage: "failed", status: "failed", detail: headline });
        deps.store.finish(runtimeId, {
          status: "failed",
          services: [],
          error: { message: headline, explanation, logs: errorLines },
          historySaved: true,
        });
        return;
      }

      if (coordinator.isUserDeletingOrDeleted(userId)) return;
      const reach = finished.url ? await checkUrlReachable(finished.url, deps.fetchImpl) : null;
      if (coordinator.isUserDeletingOrDeleted(userId)) return;
      await deps.repo.updateDeploymentById?.(userId, dbDeploymentId, {
        status: "live",
        providerDeploymentId,
        liveUrl: finished.url,
        completedAt,
        lastSyncedAt: completedAt,
        ...(finished.projectId ? { vercelProjectId: finished.projectId } : {}),
      });
      // L1: Only refresh active metadata when the project has not been deleted in the meantime.
      const latestProject = (await deps.repo.getProjectWithDeployments?.(userId, project.id))?.project;
      if (latestProject && latestProject.providerState !== "deleted") {
        await deps.repo.updateProjectMetadata?.(userId, project.id, {
          providerState: "active",
          lastSyncedAt: completedAt,
          ...(finished.projectId ? { vercelProjectId: finished.projectId } : {}),
          ...(finished.name || providerProjectName ? { vercelProjectName: finished.name ?? providerProjectName } : {}),
          ...(auth.providerAccountId ? { vercelProviderAccountId: auth.providerAccountId } : {}),
        });
      }
      if (operationId) {
        await deps.repo.updateOperation?.(operationId, "succeeded", finished.url ? `Redeployed live at ${finished.url}` : "Redeployed successfully.");
      }
      logs.stage("live", "Your redeployed site is live");
      deps.store.addEvent(runtimeId, {
        role: "frontend",
        platform: "vercel",
        stage: "live",
        status: "done",
        detail: reach?.protectionDetected
          ? "Live, but Vercel asks visitors to sign in. Turn off Deployment Protection in project settings."
          : `Live at ${finished.url}`,
        ...(finished.url ? { url: finished.url } : {}),
      });
      deps.store.addSummary(runtimeId, {
        service: "frontend",
        platform: "vercel",
        message: `Redeployed ${project.name} on Vercel${finished.url ? ` at ${finished.url}` : ""}.`.slice(0, 300),
        ...(finished.url ? { url: finished.url } : {}),
        seconds: Math.max(0, Math.round((now() - startedAt) / 1000)),
      });
      deps.store.finish(runtimeId, {
        status: "live",
        services: [{ role: "frontend", platform: "vercel", ...(finished.url ? { url: finished.url } : {}) }],
        historySaved: true,
      });
    } catch (err) {
      await follower.stop().catch(() => {});
      const message = clean(
        err instanceof VercelApiError ? err.message : "Redeployment stopped unexpectedly while monitoring Vercel.",
        400,
      );
      if (!coordinator.isUserDeletingOrDeleted(userId)) {
        await deps.repo
          .updateDeploymentById?.(userId, dbDeploymentId, {
            status: "failed",
            errorSummary: message,
            completedAt: new Date(now()).toISOString(),
            extraSecrets,
          })
          .catch(() => {});
        if (operationId) await deps.repo.updateOperation?.(operationId, "failed", message);
        deps.store.addEvent(runtimeId, { role: "frontend", platform: "vercel", stage: "failed", status: "failed", detail: message });
        deps.store.finish(runtimeId, { status: "failed", services: [], error: { message, logs: [] }, historySaved: true });
      }
    } finally {
      await deps.repo.releaseOperationLock?.(userId, project.id, "redeploy").catch(() => {});
      releaseUserOp?.();
    }
  }

  async function startVercelRedeploy(
    userId: string,
    projectId: string,
    options: { sourceDeploymentId?: string; idempotencyKey?: string } = {},
  ): Promise<{ result: RedeployStartResult; done: Promise<void> }> {
    const idempotencyKey = options.idempotencyKey?.trim() || undefined;
    if (idempotencyKey && !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      throw new ProjectManagerError("Invalid idempotency key format.", 400, "invalid_idempotency_key");
    }

    const { project, deployments } = await ensureProjectWithDeployments(userId, projectId);
    const vercelDeps = vercelDeploymentsOf(deployments);
    if (vercelDeps.length === 0) {
      throw new ProjectManagerError(
        "Redeployment is currently supported only for Vercel frontend projects.",
        400,
        "unsupported_provider",
      );
    }
    if (project.providerState === "deleted") {
      throw new ProjectManagerError(
        "This project was deleted on Vercel. Upload the project again to create a new deployment.",
        409,
        "provider_deleted",
        { requiresReupload: true },
      );
    }
    if (project.archivedAt) {
      throw new ProjectManagerError(
        "Restore this archived project before redeploying it.",
        409,
        "project_archived",
      );
    }

    if (idempotencyKey && deps.repo.findDeploymentByIdempotencyKey) {
      const existing = await deps.repo.findDeploymentByIdempotencyKey(userId, projectId, idempotencyKey);
      if (existing) {
        return {
          result: {
            deploymentId: existing.appDeploymentId,
            recordId: existing.id,
            providerDeploymentId: existing.providerDeploymentId,
            status: existing.status,
            deduped: true,
          },
          done: Promise.resolve(),
        };
      }
    }

    const acquired = (await deps.repo.tryAcquireOperationLock?.(userId, projectId, "redeploy")) ?? true;
    if (!acquired) {
      throw new ProjectManagerError(
        "Another redeployment or deletion is already in progress for this project. Wait for it to finish.",
        409,
        "operation_in_progress",
      );
    }

    const releaseUserOp = coordinator.tryBeginUserOperation(userId);
    if (!releaseUserOp) {
      await deps.repo.releaseOperationLock?.(userId, projectId, "redeploy").catch(() => {});
      throw new ProjectManagerError(
        "Account deletion is currently in progress.",
        409,
        "account_deletion_in_progress",
      );
    }

    let opId: string | null = null;
    let handedOff = false;
    try {
      const auth = await resolveUserVercelAuth(userId, deps);
      const source = options.sourceDeploymentId
        ? vercelDeps.find((d) => d.id === options.sourceDeploymentId)
        : vercelDeps.find((d) => Boolean(d.providerDeploymentId) && !d.providerDeletedAt);

      if (!source || !source.providerDeploymentId || source.providerDeletedAt) {
        throw new ProjectManagerError(
          "The original Vercel deployment reference is unavailable. Upload the project ZIP again to deploy a fresh copy.",
          409,
          "source_unavailable",
          { requiresReupload: true },
        );
      }

      assertAccountMatchesProject(auth, project, source);

      // Verify the original deployment still exists on Vercel and capture stable prj_... ID.
      let sourceInfo: Awaited<ReturnType<typeof getDeployment>>;
      try {
        sourceInfo = await getDeployment(auth.token, source.providerDeploymentId, auth.teamId, deps.fetchImpl);
      } catch (err) {
        if (isAuthError(err)) {
          await markInvalidAuth(userId);
          throw new ProjectManagerError(
            "Your Vercel authorization is invalid or expired. Reconnect Vercel in Connected Accounts.",
            403,
            "reconnect_required",
            { reconnectRequired: true },
          );
        }
        if (isRateLimitError(err)) {
          throw new ProjectManagerError(
            "Vercel rate limit reached. Wait a moment before redeploying.",
            429,
            "rate_limited",
            { retryAfterSec: err instanceof VercelApiError ? err.retryAfterSec ?? undefined : undefined },
          );
        }
        if (isNotFoundError(err)) {
          await deps.repo.updateDeploymentById?.(userId, source.id, {
            providerDeletedAt: new Date(now()).toISOString(),
            lastSyncedAt: new Date(now()).toISOString(),
          });
          throw new ProjectManagerError(
            "The original deployment no longer exists on Vercel. Upload the project ZIP again to redeploy.",
            409,
            "source_unavailable",
            { requiresReupload: true },
          );
        }
        throw new ProjectManagerError(
          "Could not verify the original deployment on Vercel right now. Please try again.",
          502,
          "provider_error",
        );
      }

      if (sourceInfo.deletedAt) {
        await deps.repo.updateDeploymentById?.(userId, source.id, {
          providerDeletedAt: new Date(sourceInfo.deletedAt).toISOString(),
          lastSyncedAt: new Date(now()).toISOString(),
        });
        throw new ProjectManagerError(
          "The original deployment was deleted on Vercel. Upload the project ZIP again to create a new deployment.",
          409,
          "source_unavailable",
          { requiresReupload: true },
        );
      }

      const verifiedProjectId = sourceInfo.projectId ?? project.vercelProjectId ?? source.vercelProjectId ?? null;
      const verifiedProjectName = sourceInfo.name ?? project.vercelProjectName ?? source.providerResourceId ?? null;

      // M1: Persist the queued deployment attempt & operation record BEFORE calling
      // Vercel so retries/idempotency keys and ambiguous network outcomes are tracked.
      const runtime = deps.store.create(project.appProjectId, project.name, userId);
      const queuedRow = await deps.repo.createRedeployRow?.({
        userId,
        projectId: project.id,
        appDeploymentId: runtime.id,
        sourceDeploymentId: source.id,
        providerDeploymentId: null,
        providerResourceId: verifiedProjectName,
        vercelProjectId: verifiedProjectId,
        teamId: auth.teamId ?? null,
        idempotencyKey: idempotencyKey ?? null,
        status: "queued",
        liveUrl: null,
      });

      if (!queuedRow) {
        throw new ProjectManagerError("Could not persist the redeployment attempt before contacting Vercel.", 500, "db_error");
      }

      const op = await deps.repo.recordOperation?.({
        userId,
        projectId: project.id,
        provider: "vercel",
        operation: "redeploy",
        status: "started",
        idempotencyKey: idempotencyKey ?? null,
        detail: "Queued Vercel redeployment attempt.",
      });
      opId = op?.id ?? null;

      let created: Awaited<ReturnType<typeof redeployDeployment>>;
      try {
        created = await redeployDeployment(auth.token, {
          deploymentId: source.providerDeploymentId,
          projectId: verifiedProjectId,
          name: verifiedProjectName,
          target: "production",
          teamId: auth.teamId,
          fetchImpl: deps.fetchImpl,
        });
      } catch (err) {
        if (isAmbiguousProviderError(err)) {
          const note =
            "Vercel did not confirm whether the redeployment started (network error, timeout, or server error). Refresh status or check your Vercel dashboard before retrying.";
          await deps.repo.updateDeploymentById?.(userId, queuedRow.id, {
            errorSummary: note,
            lastSyncedAt: new Date(now()).toISOString(),
            extraSecrets: [auth.token],
          }).catch(() => {});
          if (opId) await deps.repo.updateOperation?.(opId, "started", "Outcome unknown; check Vercel before retrying.");
          deps.store.setPersistence(runtime.id, { historySaved: true, persistenceWarning: note });
          deps.store.addEvent(runtime.id, {
            role: "frontend",
            platform: "vercel",
            stage: "queued",
            status: "running",
            detail: note,
          });
          throw new ProjectManagerError(note, 502, "outcome_unknown", {
            deploymentId: runtime.id,
            recordId: queuedRow.id,
            outcomeUnknown: true,
          });
        }

        const completedAt = new Date(now()).toISOString();
        let managerErr: ProjectManagerError;
        if (isAuthError(err)) {
          await markInvalidAuth(userId);
          managerErr = new ProjectManagerError(
            "Your Vercel authorization is invalid or expired. Reconnect Vercel in Connected Accounts.",
            403,
            "reconnect_required",
            { reconnectRequired: true, deploymentId: runtime.id, recordId: queuedRow.id },
          );
        } else if (isRateLimitError(err)) {
          managerErr = new ProjectManagerError(
            "Vercel rate limit reached. Wait a moment before redeploying.",
            429,
            "rate_limited",
            {
              retryAfterSec: err instanceof VercelApiError ? err.retryAfterSec ?? undefined : undefined,
              deploymentId: runtime.id,
              recordId: queuedRow.id,
            },
          );
        } else if (isSourceUnavailableError(err)) {
          managerErr = new ProjectManagerError(
            "Vercel cannot redeploy this original deployment (its source files may no longer be available or it was replaced by a newer production deployment). Upload the project ZIP again to deploy a new version.",
            409,
            "source_unavailable",
            { requiresReupload: true, deploymentId: runtime.id, recordId: queuedRow.id },
          );
        } else {
          managerErr = new ProjectManagerError(
            sanitizeSensitiveText(
              err instanceof VercelApiError ? err.message : "Vercel rejected the redeployment request.",
              [auth.token],
              300,
            ),
            502,
            "provider_error",
            { deploymentId: runtime.id, recordId: queuedRow.id },
          );
        }

        await deps.repo.updateDeploymentById?.(userId, queuedRow.id, {
          status: "failed",
          errorSummary: managerErr.message,
          completedAt,
          extraSecrets: [auth.token],
        }).catch(() => {});
        if (opId) await deps.repo.updateOperation?.(opId, "failed", managerErr.message);
        deps.store.addEvent(runtime.id, { role: "frontend", platform: "vercel", stage: "failed", status: "failed", detail: managerErr.message });
        deps.store.finish(runtime.id, { status: "failed", services: [], error: { message: managerErr.message, logs: [] }, historySaved: true });
        throw managerErr;
      }

      const initialStatus = mapVercelStatus(created.status);
      let persistenceWarning: string | undefined;
      try {
        await deps.repo.updateDeploymentById?.(userId, queuedRow.id, {
          providerDeploymentId: created.id,
          providerResourceId: created.name ?? verifiedProjectName,
          vercelProjectId: created.projectId ?? verifiedProjectId,
          teamId: auth.teamId ?? null,
          status: initialStatus,
          liveUrl: created.url,
          lastSyncedAt: new Date(now()).toISOString(),
        });
        const freshProject = (await deps.repo.getProjectWithDeployments?.(userId, project.id))?.project;
        if (freshProject && freshProject.providerState !== "deleted") {
          await deps.repo.updateProjectMetadata?.(userId, project.id, {
            providerState: "active",
            lastSyncedAt: new Date(now()).toISOString(),
            ...(created.projectId ?? verifiedProjectId ? { vercelProjectId: created.projectId ?? verifiedProjectId } : {}),
            ...(created.name ?? verifiedProjectName ? { vercelProjectName: created.name ?? verifiedProjectName } : {}),
            ...(auth.hostingAccountId ? { vercelHostingAccountId: auth.hostingAccountId } : {}),
            ...(auth.providerAccountId ? { vercelProviderAccountId: auth.providerAccountId } : {}),
          });
        }
        if (opId) {
          await deps.repo.updateOperation?.(opId, "started", `Triggered Vercel redeployment ${created.id}.`);
        }
      } catch {
        persistenceWarning = `Redeployment ${created.id} started on Vercel, but updating local history failed temporarily.`;
      }

      deps.store.setPersistence(runtime.id, {
        historySaved: !persistenceWarning,
        ...(persistenceWarning ? { persistenceWarning } : {}),
      });
      deps.store.addEvent(runtime.id, {
        role: "frontend",
        platform: "vercel",
        stage: "pushing",
        status: "done",
        detail: "Queued redeployment from the existing Vercel deployment",
      });

      handedOff = true;
      const done = watchRedeploy({
        userId,
        project,
        runtimeId: runtime.id,
        dbDeploymentId: queuedRow.id,
        providerDeploymentId: created.id,
        providerProjectName: created.name ?? verifiedProjectName,
        auth,
        operationId: opId,
        releaseUserOp,
      });

      return {
        result: {
          deploymentId: runtime.id,
          recordId: queuedRow.id,
          providerDeploymentId: created.id,
          status: initialStatus,
          deduped: false,
          ...(persistenceWarning ? { persistenceWarning } : {}),
        },
        done,
      };
    } catch (err) {
      await deps.repo.releaseOperationLock?.(userId, projectId, "redeploy").catch(() => {});
      if (opId && !(err instanceof ProjectManagerError && err.outcomeUnknown)) {
        await deps.repo.updateOperation?.(opId, "failed", err instanceof Error ? err.message : "Redeploy failed.");
      }
      if (!handedOff) releaseUserOp();
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 3C: Destructive Vercel Project Deletion (never touches Render)
  // ---------------------------------------------------------------------------
  async function deleteVercelProject(
    userId: string,
    projectId: string,
    rawConfirmName: unknown,
  ): Promise<DeleteVercelResult> {
    const { project, deployments } = await ensureProjectWithDeployments(userId, projectId);
    const confirmName = typeof rawConfirmName === "string" ? rawConfirmName.trim() : "";
    if (!confirmName || confirmName !== project.name) {
      throw new ProjectManagerError(
        "Type the exact project name to confirm deleting the hosted Vercel project.",
        400,
        "confirmation_mismatch",
      );
    }

    const vercelDeps = vercelDeploymentsOf(deployments);
    if (vercelDeps.length === 0) {
      throw new ProjectManagerError(
        "This project does not have a Vercel frontend to delete. Render backends are never deleted by this action.",
        400,
        "unsupported_provider",
      );
    }

    if (project.providerState === "deleted") {
      return {
        ok: true,
        alreadyDeleted: true,
        project,
        message: "This Vercel project was already marked as deleted. Historical records remain preserved.",
      };
    }

    const acquired = (await deps.repo.tryAcquireOperationLock?.(userId, projectId, "delete")) ?? true;
    if (!acquired) {
      throw new ProjectManagerError(
        "Another redeployment or deletion is already in progress for this project. Wait for it to finish.",
        409,
        "operation_in_progress",
      );
    }

    const releaseUserOp = coordinator.tryBeginUserOperation(userId);
    if (!releaseUserOp) {
      await deps.repo.releaseOperationLock?.(userId, projectId, "delete").catch(() => {});
      throw new ProjectManagerError(
        "Account deletion is currently in progress.",
        409,
        "account_deletion_in_progress",
      );
    }

    try {
      const auth = await resolveUserVercelAuth(userId, deps);
      assertAccountMatchesProject(auth, project, vercelDeps[0]);

      const { stableId, fallbackName } = resolveTrustedProjectIdentifier(project, vercelDeps);
      if (!stableId && !fallbackName) {
        throw new ProjectManagerError(
          "No verified Vercel project identifier is stored for this project. Delete it directly in your Vercel dashboard if it exists.",
          409,
          "missing_provider_id",
        );
      }

      // M2: Prefer stable prj_... ID. NEVER delete solely by name when account identity is ambiguous!
      let targetId = stableId;
      if (!targetId && fallbackName) {
        if (!project.vercelProviderAccountId && !project.vercelTeamId) {
          throw new ProjectManagerError(
            "This legacy project has no verified Vercel project ID or owner account identity. Delete it directly in your Vercel dashboard to avoid affecting the wrong project.",
            409,
            "ambiguous_identity",
            { reconnectRequired: true },
          );
        }
        try {
          const info = await getProject(auth.token, fallbackName, auth.teamId, deps.fetchImpl);
          if (!info) {
            if (!auth.teamId && !project.vercelProviderAccountId) {
              throw new ProjectManagerError(
                "Could not confirm this project belongs to the connected Vercel account. Local records were left unchanged.",
                409,
                "ambiguous_identity",
                { reconnectRequired: true },
              );
            }
            const deletedAt = new Date(now()).toISOString();
            const updated = await deps.repo.updateProjectMetadata?.(userId, projectId, {
              providerState: "deleted",
              providerDeletedAt: deletedAt,
              lastSyncedAt: deletedAt,
            });
            for (const dep of vercelDeps) {
              if (!dep.providerDeletedAt) {
                await deps.repo.updateDeploymentById?.(userId, dep.id, {
                  providerDeletedAt: deletedAt,
                  lastSyncedAt: deletedAt,
                });
              }
            }
            await deps.repo.recordOperation?.({
              userId,
              projectId,
              provider: "vercel",
              operation: "delete_provider",
              status: "succeeded",
              detail: "Vercel confirmed the project was already absent.",
            });
            return {
              ok: true,
              alreadyDeleted: true,
              project: updated ?? { ...project, providerState: "deleted", providerDeletedAt: deletedAt },
              message: "The project was already absent on Vercel. Historical records have been preserved.",
            };
          }
          if (!verifyProjectOwnerAccountId(info.accountId, auth)) {
            throw new ProjectManagerError(
              "The Vercel project found under this name belongs to a different account or team. Deletion was aborted.",
              409,
              "account_mismatch",
              { reconnectRequired: true },
            );
          }
          targetId = info.id;
          await deps.repo.updateProjectMetadata?.(userId, projectId, {
            vercelProjectId: info.id,
            vercelProjectName: info.name,
            ...(info.accountId ? { vercelProviderAccountId: info.accountId } : {}),
          });
        } catch (err) {
          if (err instanceof ProjectManagerError) throw err;
          if (isAuthError(err)) {
            await markInvalidAuth(userId);
            throw new ProjectManagerError(
              "Your Vercel authorization is invalid or expired. Reconnect Vercel in Connected Accounts before deleting.",
              403,
              "reconnect_required",
              { reconnectRequired: true },
            );
          }
          if (isRateLimitError(err)) {
            throw new ProjectManagerError(
              "Vercel rate limit reached. Wait a moment before retrying deletion.",
              429,
              "rate_limited",
              { retryAfterSec: err instanceof VercelApiError ? err.retryAfterSec ?? undefined : undefined },
            );
          }
          throw new ProjectManagerError(
            "Could not verify the Vercel project before deletion. No local records were changed.",
            502,
            "provider_error",
          );
        }
      }

      let outcome: Awaited<ReturnType<typeof deleteProject>>;
      try {
        outcome = await deleteProject(auth.token, targetId!, auth.teamId, deps.fetchImpl);
      } catch (err) {
        if (isAuthError(err)) {
          await markInvalidAuth(userId);
          await deps.repo.recordOperation?.({
            userId,
            projectId,
            provider: "vercel",
            operation: "delete_provider",
            status: "failed",
            detail: "Vercel rejected deletion due to expired or invalid credentials.",
          });
          throw new ProjectManagerError(
            "Your Vercel authorization is invalid or expired. Reconnect Vercel in Connected Accounts before deleting.",
            403,
            "reconnect_required",
            { reconnectRequired: true },
          );
        }
        if (isRateLimitError(err)) {
          throw new ProjectManagerError(
            "Vercel rate limit reached. Local records were left unchanged; try again shortly.",
            429,
            "rate_limited",
            { retryAfterSec: err instanceof VercelApiError ? err.retryAfterSec ?? undefined : undefined },
          );
        }
        await deps.repo.recordOperation?.({
          userId,
          projectId,
          provider: "vercel",
          operation: "delete_provider",
          status: "failed",
          detail: "Vercel did not confirm project deletion.",
        });
        throw new ProjectManagerError(
          sanitizeSensitiveText(
            err instanceof VercelApiError ? err.message : "Vercel could not delete this project right now.",
            [auth.token],
            300,
          ),
          502,
          "provider_error",
        );
      }

      // M2: Do not treat an ambiguous 404 on a legacy personal project without
      // verified provider account identity as confirmed deletion.
      if (outcome.alreadyAbsent && !auth.teamId && !project.vercelProviderAccountId) {
        throw new ProjectManagerError(
          "Vercel returned not found, but account ownership could not be verified for this legacy personal project. Local records were left unchanged.",
          409,
          "ambiguous_identity",
          { reconnectRequired: true },
        );
      }

      const deletedAt = new Date(now()).toISOString();
      const updated = await deps.repo.updateProjectMetadata?.(userId, projectId, {
        providerState: "deleted",
        providerDeletedAt: deletedAt,
        lastSyncedAt: deletedAt,
      });
      for (const dep of vercelDeps) {
        if (!dep.providerDeletedAt) {
          await deps.repo.updateDeploymentById?.(userId, dep.id, {
            providerDeletedAt: deletedAt,
            lastSyncedAt: deletedAt,
          });
        }
      }
      await deps.repo.recordOperation?.({
        userId,
        projectId,
        provider: "vercel",
        operation: "delete_provider",
        status: "succeeded",
        detail: outcome.alreadyAbsent
          ? "Vercel confirmed the project was already deleted."
          : "Deleted hosted project on Vercel; history preserved.",
      });

      const hasRender = deployments.some((d) => d.provider === "render");
      return {
        ok: true,
        alreadyDeleted: outcome.alreadyAbsent,
        project: updated ?? { ...project, providerState: "deleted", providerDeletedAt: deletedAt },
        message: outcome.alreadyAbsent
          ? "The project was already absent on Vercel. Historical records were preserved."
          : hasRender
            ? "Hosted Vercel project deleted. Your Render backend and deployment history were not touched."
            : "Hosted Vercel project deleted. Deployment history remains preserved.",
      };
    } finally {
      await deps.repo.releaseOperationLock?.(userId, projectId, "delete").catch(() => {});
      releaseUserOp();
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 3D: Provider Status Synchronization & Startup Recovery
  // ---------------------------------------------------------------------------
  async function syncProjectStatus(
    userId: string,
    projectId: string,
    options: { skipIfNoCredentials?: boolean } = {},
  ): Promise<SyncProjectResult> {
    const key = `${userId}:${projectId}`;
    const existing = inFlightProjectSync.get(key);
    if (existing) return existing;

    const task = (async (): Promise<SyncProjectResult> => {
      const releaseUserOp = beginUserOp(userId);
      try {
      const { project, deployments } = await ensureProjectWithDeployments(userId, projectId);
      const vercelDeps = vercelDeploymentsOf(deployments);
      if (vercelDeps.length === 0) {
        return {
          projectId,
          outcome: "skipped",
          providerState: project.providerState ?? "unknown",
          lastSyncedAt: project.lastSyncedAt ?? null,
          updatedDeployments: 0,
          note: "Only Vercel frontend projects are synchronized with provider status today.",
        };
      }

      const backoffUntil = backoffUntilByUser.get(userId) ?? 0;
      if (now() < backoffUntil) {
        return {
          projectId,
          outcome: "rate_limited",
          providerState: project.providerState ?? "unknown",
          lastSyncedAt: project.lastSyncedAt ?? null,
          updatedDeployments: 0,
          retryAfterSec: Math.ceil((backoffUntil - now()) / 1000),
          note: "Waiting briefly after a Vercel rate limit before syncing again.",
        };
      }

      let auth: VercelAuth;
      try {
        auth = await resolveUserVercelAuth(userId, deps);
      } catch (err) {
        if (options.skipIfNoCredentials) {
          return {
            projectId,
            outcome: "reconnect_required",
            providerState: project.providerState ?? "unknown",
            lastSyncedAt: project.lastSyncedAt ?? null,
            updatedDeployments: 0,
            note: err instanceof Error ? err.message : "Reconnect Vercel to sync status.",
          };
        }
        return {
          projectId,
          outcome: "reconnect_required",
          providerState: project.providerState ?? "unknown",
          lastSyncedAt: project.lastSyncedAt ?? null,
          updatedDeployments: 0,
          note: err instanceof Error ? err.message : "Reconnect Vercel to sync status.",
        };
      }

      try {
        assertAccountMatchesProject(auth, project, vercelDeps[0]);
      } catch (err) {
        return {
          projectId,
          outcome: "reconnect_required",
          providerState: project.providerState ?? "unknown",
          lastSyncedAt: project.lastSyncedAt ?? null,
          updatedDeployments: 0,
          note: err instanceof Error ? err.message : "Connected Vercel team does not match this project.",
        };
      }

      const syncedAt = new Date(now()).toISOString();
      const { stableId, fallbackName } = resolveTrustedProjectIdentifier(project, vercelDeps);
      const projectRef = stableId ?? fallbackName;
      let providerState: ProjectRecord["providerState"] = project.providerState ?? "unknown";
      let updatedDeployments = 0;

      if (projectRef) {
        try {
          const info = await getProject(auth.token, projectRef, auth.teamId, deps.fetchImpl);
          if (!info) {
            // M2: Do NOT treat an ambiguous 404 on a legacy name-only personal project as deleted.
            if (!stableId && !auth.teamId && !project.vercelProviderAccountId) {
              return {
                projectId,
                outcome: "reconnect_required",
                providerState,
                lastSyncedAt: project.lastSyncedAt ?? null,
                updatedDeployments: 0,
                note: "Project was not found under the connected Vercel account, and no stable project/account ID was recorded. Local status was left unchanged.",
              };
            }
            providerState = "deleted";
            await deps.repo.updateProjectMetadata?.(userId, project.id, {
              providerState: "deleted",
              providerDeletedAt: project.providerDeletedAt ?? syncedAt,
              lastSyncedAt: syncedAt,
            });
            for (const dep of vercelDeps) {
              if (!dep.providerDeletedAt) {
                await deps.repo.updateDeploymentById?.(userId, dep.id, {
                  providerDeletedAt: syncedAt,
                  lastSyncedAt: syncedAt,
                });
                updatedDeployments += 1;
              }
            }
            await deps.repo.recordOperation?.({
              userId,
              projectId: project.id,
              provider: "vercel",
              operation: "sync",
              status: "succeeded",
              detail: "Detected that the project was removed on Vercel.",
            });
            return {
              projectId,
              outcome: "deleted",
              providerState: "deleted",
              lastSyncedAt: syncedAt,
              updatedDeployments,
              note: "This project is no longer present on Vercel. Historical records were preserved.",
            };
          }

          if (!verifyProjectOwnerAccountId(info.accountId, auth)) {
            return {
              projectId,
              outcome: "reconnect_required",
              providerState,
              lastSyncedAt: project.lastSyncedAt ?? null,
              updatedDeployments: 0,
              note: "The project returned by Vercel belongs to a different account or team. Reconnect the original Vercel account.",
            };
          }

          providerState = "active";
          await deps.repo.updateProjectMetadata?.(userId, project.id, {
            providerState: "active",
            vercelProjectId: info.id,
            vercelProjectName: info.name,
            ...(info.accountId ? { vercelProviderAccountId: info.accountId } : {}),
            lastSyncedAt: syncedAt,
          });
        } catch (err) {
          if (isAuthError(err)) {
            await markInvalidAuth(userId);
            return {
              projectId,
              outcome: "reconnect_required",
              providerState,
              lastSyncedAt: project.lastSyncedAt ?? null,
              updatedDeployments: 0,
              note: "Your Vercel credentials expired or were revoked. Reconnect Vercel in Connected Accounts.",
            };
          }
          if (isRateLimitError(err)) {
            const waitSec = err instanceof VercelApiError && err.retryAfterSec ? err.retryAfterSec : 60;
            backoffUntilByUser.set(userId, now() + waitSec * 1000);
            return {
              projectId,
              outcome: "rate_limited",
              providerState,
              lastSyncedAt: project.lastSyncedAt ?? null,
              updatedDeployments: 0,
              retryAfterSec: waitSec,
              note: "Vercel rate limit reached. Local status was not changed.",
            };
          }
          // Transient network/timeout/5xx error: NEVER mark project deleted!
          return {
            projectId,
            outcome: "transient_error",
            providerState,
            lastSyncedAt: project.lastSyncedAt ?? null,
            updatedDeployments: 0,
            note: "Could not reach Vercel right now. Local status was left unchanged.",
          };
        }
      }

      // Sync latest deployment plus any in-progress deployments (capped).
      const candidates: ComponentDeploymentRecord[] = [];
      for (const dep of vercelDeps) {
        if (!dep.providerDeploymentId) continue;
        if (candidates.length === 0 || !isTerminalStatus(dep.status)) {
          if (!candidates.some((c) => c.id === dep.id)) candidates.push(dep);
        }
        if (candidates.length >= MAX_DEPLOYMENTS_PER_SYNC) break;
      }

      for (const dep of candidates) {
        try {
          const info = await getDeployment(auth.token, dep.providerDeploymentId!, auth.teamId, deps.fetchImpl);
          if (info.deletedAt) {
            await deps.repo.updateDeploymentById?.(userId, dep.id, {
              providerDeletedAt: new Date(info.deletedAt).toISOString(),
              lastSyncedAt: syncedAt,
            });
            updatedDeployments += 1;
            continue;
          }
          const nextStatus = mapVercelStatus(info.readyState ?? info.status);
          await deps.repo.updateDeploymentById?.(userId, dep.id, {
            status: nextStatus,
            liveUrl: info.url ?? undefined,
            errorSummary: nextStatus === "failed" ? info.error ?? undefined : undefined,
            completedAt: isTerminalStatus(nextStatus) ? dep.completedAt ?? syncedAt : undefined,
            vercelProjectId: info.projectId ?? undefined,
            lastSyncedAt: syncedAt,
            extraSecrets: [auth.token],
          });
          updatedDeployments += 1;
        } catch (err) {
          if (isAuthError(err)) {
            await markInvalidAuth(userId);
            return {
              projectId,
              outcome: "reconnect_required",
              providerState,
              lastSyncedAt: syncedAt,
              updatedDeployments,
              note: "Your Vercel credentials expired or were revoked. Reconnect Vercel in Connected Accounts.",
            };
          }
          if (isRateLimitError(err)) {
            const waitSec = err instanceof VercelApiError && err.retryAfterSec ? err.retryAfterSec : 60;
            backoffUntilByUser.set(userId, now() + waitSec * 1000);
            return {
              projectId,
              outcome: "rate_limited",
              providerState,
              lastSyncedAt: syncedAt,
              updatedDeployments,
              retryAfterSec: waitSec,
              note: "Vercel rate limit reached during sync. Remaining deployments will sync later.",
            };
          }
          if (isNotFoundError(err)) {
            await deps.repo.updateDeploymentById?.(userId, dep.id, {
              providerDeletedAt: dep.providerDeletedAt ?? syncedAt,
              lastSyncedAt: syncedAt,
            });
            updatedDeployments += 1;
          }
          // Ignore transient single-deployment errors without marking deleted.
        }
      }

      if (!projectRef) {
        await deps.repo.updateProjectMetadata?.(userId, project.id, { lastSyncedAt: syncedAt });
      }

      return {
        projectId,
        outcome: "synced",
        providerState,
        lastSyncedAt: syncedAt,
        updatedDeployments,
      };
      } finally {
        releaseUserOp();
      }
    })();

    inFlightProjectSync.set(key, task);
    try {
      return await task;
    } finally {
      if (inFlightProjectSync.get(key) === task) inFlightProjectSync.delete(key);
    }
  }

  async function syncUserProjects(
    userId: string,
    options: { mode?: "manual" | "auto" } = {},
  ): Promise<SyncDashboardResult> {
    const mode = options.mode ?? "manual";
    const releaseUserOp = beginUserOp(userId);
    try {
    const cooldownMs = mode === "auto" ? AUTO_SYNC_COOLDOWN_MS : MANUAL_SYNC_COOLDOWN_MS;
    const lastRun = lastSyncByUser.get(userId) ?? 0;
    const currentMs = now();

    if (currentMs - lastRun < cooldownMs) {
      return {
        results: [],
        syncedCount: 0,
        deletedCount: 0,
        reconnectRequired: false,
        rateLimited: false,
        lastSyncedAt: new Date(lastRun).toISOString(),
        note: "Status was just refreshed. Wait a few seconds before refreshing again.",
      };
    }

    const backoffUntil = backoffUntilByUser.get(userId) ?? 0;
    if (currentMs < backoffUntil) {
      return {
        results: [],
        syncedCount: 0,
        deletedCount: 0,
        reconnectRequired: false,
        rateLimited: true,
        lastSyncedAt: new Date(lastRun || currentMs).toISOString(),
        note: `Vercel rate limit active. Try again in ${Math.ceil((backoffUntil - currentMs) / 1000)}s.`,
      };
    }

    lastSyncByUser.set(userId, currentMs);
    const items = (await deps.repo.listUserProjectsForSync?.(userId, 20)) ?? [];
    const results: SyncProjectResult[] = [];

    for (const { project } of items) {
      const outcome = await syncProjectStatus(userId, project.id, { skipIfNoCredentials: true });
      results.push(outcome);
      if (outcome.outcome === "reconnect_required" || outcome.outcome === "rate_limited") {
        break;
      }
    }

    const syncedCount = results.filter((r) => r.outcome === "synced").length;
    const deletedCount = results.filter((r) => r.outcome === "deleted").length;
    const reconnectRequired = results.some((r) => r.outcome === "reconnect_required");
    const rateLimited = results.some((r) => r.outcome === "rate_limited");
    const note = reconnectRequired
      ? results.find((r) => r.outcome === "reconnect_required")?.note
      : rateLimited
        ? results.find((r) => r.outcome === "rate_limited")?.note
        : deletedCount > 0
          ? `${deletedCount} project${deletedCount === 1 ? "" : "s"} no longer exist on Vercel.`
          : undefined;

    return {
      results,
      syncedCount,
      deletedCount,
      reconnectRequired,
      rateLimited,
      lastSyncedAt: new Date(currentMs).toISOString(),
      ...(note ? { note } : {}),
    };
    } finally {
      releaseUserOp();
    }
  }

  /**
   * Recovers interrupted Vercel deployments left in queued/building/deploying
   * across server restarts by checking real status from Vercel.
   */
  async function recoverInterruptedDeployments(): Promise<number> {
    if (!deps.repo.isConfigured() || !deps.hostingRepo.isConfigured()) return 0;
    const cutoff = new Date(now() - STARTUP_RECOVERY_AGE_MS).toISOString();
    const stuck = (await deps.repo.listInProgressVercelDeployments?.(cutoff, 25)) ?? [];
    const seen = new Set<string>();
    let recovered = 0;
    for (const item of stuck) {
      const key = `${item.userId}:${item.project.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const res = await syncProjectStatus(item.userId, item.project.id, { skipIfNoCredentials: true });
        if (res.outcome === "synced" || res.outcome === "deleted") recovered += 1;
      } catch {
        // Skip gracefully; never crash server startup.
      }
    }
    return recovered;
  }

  return {
    renameProject,
    archiveProject,
    restoreProject,
    startVercelRedeploy,
    deleteVercelProject,
    syncProjectStatus,
    syncUserProjects,
    recoverInterruptedDeployments,
  };
}
