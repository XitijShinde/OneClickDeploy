import fs from "node:fs";
import path from "node:path";
import express, { Router } from "express";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import type { DashboardRepository } from "../db/repository.js";
import { getSupabaseAdminClient } from "../db/supabaseAdmin.js";
import { pastedTokenKey } from "../deploy/integration.js";
import { createDeployRateLimiter, type RateLimitOptions } from "../deploy/rateLimit.js";
import type { DeploymentStore } from "../deploy/records.js";
import type { TokenStore } from "../deploy/tokenStore.js";
import { createAccountCleanupQueue, type AccountCleanupQueue } from "./cleanupQueue.js";
import { deletionCoordinator, type UserDeletionCoordinator } from "./deletionLock.js";
import { createRequireAuth, type AuthMiddlewareOptions } from "./middleware.js";
import { verifyRecentReauth, type ReauthVerification } from "./supabase.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ProjectMeta = {
  hash: string;
  name: string;
  withheldSecretFiles: string[];
  fileCount?: number;
  ownerUserId?: string;
};

export type AdminDeleteUserResult = {
  outcome: "deleted" | "already_deleted" | "failed" | "unknown";
  message?: string;
};

export type AuthRouterDependencies = {
  deploymentStore?: DeploymentStore;
  tokenStore?: TokenStore;
  hostingRepo?: HostingAccountsRepository;
  dashboardRepo?: DashboardRepository;
  cleanupQueue?: AccountCleanupQueue;
  coordinator?: UserDeletionCoordinator;
  deleteRateLimit?: RateLimitOptions;
  /** Injectable for tests; defaults to live Supabase Auth JWT `amr` verification. */
  verifyReauth?: (token: string, expectedUserId: string) => ReauthVerification;
  /** Injectable for tests; defaults to supabaseAdmin.auth.admin.deleteUser + getUserById reconciliation. */
  adminDeleteUser?: (userId: string) => Promise<AdminDeleteUserResult>;
};

function isUserNotFoundError(err: { status?: number; code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.status === 404 || err.code === "user_not_found") return true;
  return typeof err.message === "string" && /user not found/i.test(err.message);
}

function isAmbiguousAdminError(err: { status?: number; message?: string } | null | undefined): boolean {
  if (!err) return true;
  if (typeof err.status === "number" && err.status >= 500) return true;
  if (typeof err.status === "number" && err.status >= 400 && err.status < 500) return false;
  return true;
}

async function defaultAdminDeleteUser(userId: string): Promise<AdminDeleteUserResult> {
  const admin = getSupabaseAdminClient();
  if (!admin) {
    return { outcome: "failed", message: "Account deletion is not configured on the server." };
  }

  try {
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (!error) return { outcome: "deleted" };
    if (isUserNotFoundError(error)) return { outcome: "already_deleted" };
    if (!isAmbiguousAdminError(error)) {
      return { outcome: "failed", message: "Could not delete your account right now. Please try again." };
    }
  } catch {
    // Ambiguous network/timeout failure — verify user existence before deciding.
  }

  try {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (data?.user) {
      return {
        outcome: "failed",
        message: "Account deletion could not be completed. Your account and data were preserved.",
      };
    }
    if (isUserNotFoundError(error)) {
      return { outcome: "already_deleted" };
    }
  } catch {
    // Still unreachable; do NOT wipe local files or falsely claim success.
  }

  return {
    outcome: "unknown",
    message:
      "We could not confirm whether your account was deleted due to a temporary authentication service error. Please try again in a moment.",
  };
}

/** Every project the user has, listed before the database removes them. */
async function dashboardProjectIdsOf(repo: DashboardRepository | undefined, userId: string): Promise<string[]> {
  const ids: string[] = [];
  if (!repo?.isConfigured()) return ids;
  try {
    for (let page = 1, pages = 1; page <= pages; page++) {
      const found = await repo.listProjects(userId, { lifecycle: "all", archived: "include", page, pageSize: 50 });
      ids.push(...found.items.map((item) => item.id));
      pages = found.totalPages;
    }
  } catch {
    // Fingerprints hold only file hashes, so they never stop a deletion.
    console.error("Listing projects before an account deletion failed; some fingerprints may stay.");
  }
  return ids;
}

export function createAuthRouter(
  dataDir: string,
  authOptions: AuthMiddlewareOptions = {},
  deps: AuthRouterDependencies = {},
): Router {
  const projectsDir = path.join(dataDir, "projects");
  const requireAuth = createRequireAuth(authOptions);
  const coordinator = deps.coordinator ?? deletionCoordinator;
  const verifyReauth = deps.verifyReauth ?? verifyRecentReauth;
  const adminDeleteUser = deps.adminDeleteUser ?? defaultAdminDeleteUser;
  const cleanupQueue =
    deps.cleanupQueue ??
    createAccountCleanupQueue({
      dataDir,
      deploymentStore: deps.deploymentStore,
      tokenStore: deps.tokenStore,
      coordinator,
      isLegacyKeyShared: async (key, userId) => {
        if (!deps.hostingRepo?.hasOtherUserWithInstallation) return true;
        return deps.hostingRepo.hasOtherUserWithInstallation(key, userId);
      },
    });

  const deleteLimiter = createDeployRateLimiter({
    maxRequests: 5,
    windowMs: 15 * 60_000,
    keyFn: (req) => req.authUser?.id ?? req.ip ?? "anonymous",
    ...deps.deleteRateLimit,
  });

  const router = Router();
  const json = express.json({ limit: "4kb" });

  // Confirms the server accepts the caller's Supabase access token and returns
  // the verified user identity (never trusting any ID sent in the request body).
  router.get("/auth/me", requireAuth, (req, res) => {
    res.json({ user: req.authUser });
  });

  // Separate endpoint checking server-verified recent interactive reauthentication
  // (`amr` timestamp within 5 minutes). Keeps /api/auth/me response unchanged.
  router.get("/auth/reauth-status", requireAuth, (req, res) => {
    const result = verifyReauth(req.authToken ?? "", req.authUser!.id);
    res.json({
      recentReauth: result.recent,
      method: result.method,
      authenticatedAt: result.authenticatedAt,
      expiresInSec: result.expiresInSec,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  });

  // Permanently deletes ONLY the authenticated user's OneClick Deploy account
  // and user-owned data. Makes zero calls to Vercel or Render so live websites
  // remain online.
  router.delete("/auth/account", requireAuth, deleteLimiter, json, async (req, res) => {
    const userId = req.authUser!.id;
    const confirmation = req.body?.confirm;

    if (confirmation !== "DELETE") {
      res.status(400).json({
        error: "Type DELETE in uppercase to permanently delete your account.",
        code: "confirmation_mismatch",
      });
      return;
    }

    const reauth = verifyReauth(req.authToken ?? "", userId);
    if (!reauth.recent) {
      res.status(403).json({
        error: "Please verify your identity again (within the last 5 minutes) before deleting your account.",
        code: "reauth_required",
        reason: reauth.reason ?? "expired",
      });
      return;
    }

    if (!deps.adminDeleteUser && !getSupabaseAdminClient()) {
      res.status(503).json({
        error: "Account deletion is not configured on the server yet.",
        code: "admin_unavailable",
      });
      return;
    }

    if (!coordinator.tryBeginAccountDeletion(userId)) {
      res.status(409).json({
        error:
          "Wait for your active deployment or account operation to finish before deleting your account.",
        code: coordinator.isUserDeleting(userId)
          ? "account_deletion_in_progress"
          : "active_operation_in_progress",
      });
      return;
    }

    let deleteConfirmed = false;
    let keepDeletionLock = false;
    try {
      // Check active DB locks and running local deployment records before deleting.
      if (deps.dashboardRepo?.isConfigured() && deps.dashboardRepo.hasActiveOperationForUser) {
        let hasActiveDbOp = false;
        try {
          hasActiveDbOp = await deps.dashboardRepo.hasActiveOperationForUser(userId);
        } catch {
          res.status(503).json({
            error: "Could not verify active deployments right now. Please try again.",
            code: "db_unavailable",
          });
          return;
        }
        if (hasActiveDbOp) {
          res.status(409).json({
            error: "Wait for your active redeployment or project deletion to finish before deleting your account.",
            code: "active_operation_in_progress",
          });
          return;
        }
      }

      if (deps.deploymentStore?.hasActiveForUser?.(userId)) {
        res.status(409).json({
          error: "Wait for your running deployment to finish before deleting your account.",
          code: "active_operation_in_progress",
        });
        return;
      }

      // Collect ONLY owner-verified local tokenStore keys before auth cascade.
      // Never collect or delete entries solely by providerAccountId/installationId
      // when another user could reference them.
      const tokenStoreKeys: string[] = [];
      if (
        req.session?.vercel &&
        req.session.vercelOwnerUserId === userId &&
        deps.tokenStore
      ) {
        const keyOwner = deps.tokenStore.getOwner?.(req.session.vercel.sessionKey);
        if (keyOwner === userId || keyOwner === null || keyOwner === undefined) {
          tokenStoreKeys.push(req.session.vercel.sessionKey);
        }
      }
      if (req.sessionID && req.session?.vercelOwnerUserId === userId) {
        const pastedKey = pastedTokenKey(req.sessionID);
        const pastedOwner = deps.tokenStore?.getOwner?.(pastedKey);
        if (pastedOwner === userId || pastedOwner === null || pastedOwner === undefined) {
          tokenStoreKeys.push(pastedKey);
        }
      }
      const uploadedProjectIds = [...(req.session?.uploadedProjectIds ?? [])];
      const dashboardProjectIds = await dashboardProjectIdsOf(deps.dashboardRepo, userId);

      // H1: Persist minimal deletion intent BEFORE calling Supabase Admin deleteUser().
      // If durable intent persistence fails, abort immediately without deleting the account.
      try {
        cleanupQueue.enqueue({
          userId,
          state: "pending",
          tokenStoreKeys,
          uploadedProjectIds,
          dashboardProjectIds,
        });
      } catch {
        res.status(503).json({
          error: "Could not start account deletion safely right now. Your account and data were preserved.",
          code: "intent_persistence_failed",
        });
        return;
      }

      // Delete the Supabase Auth user (cascades projects, deployments,
      // hosting_accounts, oauth_nonces, deployment_operations transactionally).
      // Zero calls are made to Vercel or Render APIs.
      const adminResult = await adminDeleteUser(userId);
      if (adminResult.outcome === "failed") {
        // Definitive failure: remove intent record and release lock so user is NOT locked out.
        cleanupQueue.remove(userId);
        res.status(502).json({
          error: adminResult.message ?? "Could not delete your account. Your data was preserved.",
          code: "deletion_failed",
        });
        return;
      }
      if (adminResult.outcome === "unknown") {
        // H2: Keep durable outcome_unknown record AND active deletion lock so
        // no new operations can race before Auth reconciliation confirms state.
        keepDeletionLock = true;
        try {
          cleanupQueue.setState(
            userId,
            "outcome_unknown",
            adminResult.message ?? "Supabase deletion outcome could not be confirmed.",
          );
        } catch {
          // The pending record persisted before deleteUser() remains on disk.
        }
        res.status(502).json({
          error:
            adminResult.message ??
            "Could not confirm whether your account was deleted. Deletion protection remains active while the server reconciles your account status.",
          code: "deletion_outcome_unknown",
          outcomeUnknown: true,
          protectionActive: true,
        });
        return;
      }

      deleteConfirmed = true;
      coordinator.markUserDeleted(userId);
      try {
        cleanupQueue.setState(userId, "cleanup_pending");
      } catch {
        // The pending record already exists on disk and reconciliation will confirm absence.
      }
      const cleanupResult = await cleanupQueue.processOne(userId);

      if (req.session) {
        await new Promise<void>((resolve) => {
          req.session.destroy(() => resolve());
        });
        res.clearCookie("connect.sid");
      }

      res.json({
        ok: true,
        alreadyDeleted: adminResult.outcome === "already_deleted",
        cleanupPending: !cleanupResult.completed,
        ...(cleanupResult.completed
          ? {}
          : {
              cleanupWarning:
                "Your OneClick Deploy account was deleted, and remaining local cleanup is pending automatic retry.",
            }),
      });
    } finally {
      if (!deleteConfirmed && !keepDeletionLock) {
        coordinator.abortAccountDeletion(userId);
      }
    }
  });

  // Authorizes a signed-in user to resume an uploaded project after login.
  // A project ID alone never grants access: the project must already belong to
  // this user OR have been uploaded from this browser's HttpOnly session.
  router.post("/projects/:id/claim", requireAuth, (req, res) => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "That uploaded project is missing or has expired. Upload it again." });
      return;
    }

    const userId = req.authUser!.id;
    const release = coordinator.tryBeginUserOperation(userId);
    if (!release) {
      res.status(409).json({
        error: "Account deletion is currently in progress.",
        code: "account_deletion_in_progress",
      });
      return;
    }

    try {
      const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (meta.ownerUserId && meta.ownerUserId !== userId) {
        res.status(403).json({ error: "You do not have permission to access this uploaded project." });
        return;
      }

      if (!meta.ownerUserId) {
        const uploadedHere = Boolean(req.session?.uploadedProjectIds?.includes(id));
        if (!uploadedHere) {
          res.status(403).json({ error: "We couldn't verify that you uploaded this project. Please upload the zip again." });
          return;
        }
        meta.ownerUserId = userId;
        fs.writeFileSync(metaPath, JSON.stringify(meta));
      }

      res.json({ ok: true, projectId: id });
    } finally {
      release();
    }
  });

  // Binds an upcoming Vercel OAuth install redirect to the verified Supabase
  // user so another account on the same browser cannot inherit the connection.
  router.post("/auth/vercel/prepare", requireAuth, (req, res) => {
    const release = coordinator.tryBeginUserOperation(req.authUser!.id);
    if (!release) {
      res.status(409).json({
        error: "Account deletion is currently in progress.",
        code: "account_deletion_in_progress",
      });
      return;
    }
    if (!req.session) {
      release();
      res.json({ ok: true });
      return;
    }
    req.session.pendingVercelUserId = req.authUser!.id;
    req.session.save(() => {
      release();
      res.json({ ok: true });
    });
  });

  // Clears session-scoped uploaded project ownership on sign-out without
  // globally uninstalling the user's Vercel integration.
  router.post("/auth/logout", (req, res) => {
    if (!req.session) {
      res.json({ ok: true });
      return;
    }
    delete req.session.uploadedProjectIds;
    delete req.session.pendingVercelUserId;
    delete req.session.pendingVercelReturnTo;
    // Clear Vercel session reference if it belonged to a signed-in user so a
    // subsequent user on a shared browser cannot accidentally inherit it.
    if (req.session.vercelOwnerUserId) {
      delete req.session.vercel;
      delete req.session.vercelOwnerUserId;
    }
    req.session.save(() => {
      res.json({ ok: true });
    });
  });

  return router;
}
