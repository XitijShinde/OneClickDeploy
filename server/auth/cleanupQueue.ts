import fs from "node:fs";
import path from "node:path";
import { getSupabaseAdminClient } from "../db/supabaseAdmin.js";
import type { DeploymentStore } from "../deploy/records.js";
import type { TokenStore } from "../deploy/tokenStore.js";
import { deleteFingerprint } from "../deploy/update.js";
import { deletionCoordinator, type UserDeletionCoordinator } from "./deletionLock.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_RETRY_INTERVAL_MS = 15 * 60 * 1000;

export type CleanupRecordState = "pending" | "outcome_unknown" | "cleanup_pending";
export type AuthUserCheckResult = "exists" | "absent" | "unknown";

/**
 * Minimal durable recovery record saved atomically to disk BEFORE calling
 * Supabase Admin deleteUser(). Stores zero plaintext tokens, emails, or names,
 * and is removed automatically once deletion is aborted (user still exists) or
 * local cleanup finishes.
 */
export type PendingAccountCleanup = {
  userId: string;
  state: CleanupRecordState;
  tokenStoreKeys: string[];
  uploadedProjectIds: string[];
  /** Dashboard project ids, whose saved file fingerprints are removed too. */
  dashboardProjectIds: string[];
  createdAt: string;
  attempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
};

export type CleanupExecutionResult = {
  completed: boolean;
  outcome?: "cleaned" | "restored_existing" | "still_unknown" | "cleanup_pending";
  error?: string;
};

export type CleanupQueueOptions = {
  dataDir: string;
  deploymentStore?: DeploymentStore;
  tokenStore?: TokenStore;
  coordinator?: UserDeletionCoordinator;
  /** Optional hook to check if another user in hosting_accounts references a legacy installationId. */
  isLegacyKeyShared?: (key: string, userId: string) => Promise<boolean>;
  /** Injectable for tests; defaults to supabaseAdmin.auth.admin.getUserById(userId). */
  checkUserExists?: (userId: string) => Promise<AuthUserCheckResult>;
  /** Optional write override for tests simulating intent-persistence failure. */
  persistFile?: (targetPath: string, content: string) => void;
};

export type AccountCleanupQueue = {
  enqueue(entry: {
    userId: string;
    state?: CleanupRecordState;
    tokenStoreKeys: string[];
    uploadedProjectIds: string[];
    dashboardProjectIds?: string[];
  }): PendingAccountCleanup;
  setState(userId: string, state: CleanupRecordState, lastError?: string | null): PendingAccountCleanup | null;
  remove(userId: string): void;
  list(): PendingAccountCleanup[];
  processOne(userId: string): Promise<CleanupExecutionResult>;
  processAll(): Promise<{ processed: number; pending: number }>;
  start(intervalMs?: number): () => void;
};

function sanitizeShortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : "Local cleanup error.";
  return raw.replace(/\s+/g, " ").trim().slice(0, 180) || "Local cleanup error.";
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function isUserNotFoundError(err: { status?: number; code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.status === 404 || err.code === "user_not_found") return true;
  return typeof err.message === "string" && /user not found/i.test(err.message);
}

async function defaultCheckUserExists(userId: string): Promise<AuthUserCheckResult> {
  const admin = getSupabaseAdminClient();
  if (!admin) return "unknown";
  try {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (data?.user) return "exists";
    if (isUserNotFoundError(error)) return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
}

function normalizeState(raw: unknown): CleanupRecordState {
  if (raw === "pending" || raw === "outcome_unknown" || raw === "cleanup_pending") {
    return raw;
  }
  return "cleanup_pending";
}

export function cleanupOwnedProjectFolders(
  projectsDir: string,
  userId: string,
  uploadedProjectIds: string[],
): { errors: string[] } {
  const errors: string[] = [];
  if (!fs.existsSync(projectsDir)) return { errors };
  const allowedUnowned = new Set(uploadedProjectIds.filter((id) => UUID.test(id)));

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch (err) {
    errors.push(sanitizeShortError(err));
    return { errors };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
    const projectDir = path.join(projectsDir, entry.name);
    const metaPath = path.join(projectDir, "meta.json");
    if (!fs.existsSync(metaPath)) continue;

    const meta = readJsonSafe<{ ownerUserId?: string }>(metaPath);
    if (!meta) continue;

    const ownedByUser = meta.ownerUserId === userId;
    const unownedFromSession = !meta.ownerUserId && allowedUnowned.has(entry.name);
    if (!ownedByUser && !unownedFromSession) continue;

    try {
      fs.rmSync(projectDir, { recursive: true, force: true });
    } catch (err) {
      errors.push(sanitizeShortError(err));
    }
  }

  return { errors };
}

export function createAccountCleanupQueue(options: CleanupQueueOptions): AccountCleanupQueue {
  const queueFile = path.join(options.dataDir, "pending-account-cleanups.json");
  const projectsDir = path.join(options.dataDir, "projects");
  const coordinator = options.coordinator ?? deletionCoordinator;
  const checkUserExists = options.checkUserExists ?? defaultCheckUserExists;

  const loadEntries = (): PendingAccountCleanup[] => {
    if (!fs.existsSync(queueFile)) return [];
    const parsed = readJsonSafe<unknown>(queueFile);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Partial<PendingAccountCleanup> & { userId: string } =>
          Boolean(item && typeof item === "object" && typeof (item as PendingAccountCleanup).userId === "string"),
      )
      .map((item) => ({
        userId: item.userId,
        state: normalizeState(item.state),
        tokenStoreKeys: Array.isArray(item.tokenStoreKeys) ? item.tokenStoreKeys : [],
        uploadedProjectIds: Array.isArray(item.uploadedProjectIds) ? item.uploadedProjectIds : [],
        dashboardProjectIds: Array.isArray(item.dashboardProjectIds) ? item.dashboardProjectIds : [],
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
        attempts: typeof item.attempts === "number" ? item.attempts : 0,
        lastAttemptAt: typeof item.lastAttemptAt === "string" ? item.lastAttemptAt : null,
        lastError: typeof item.lastError === "string" ? item.lastError : null,
      }));
  };

  const saveEntries = (entries: PendingAccountCleanup[]): void => {
    if (entries.length === 0) {
      if (fs.existsSync(queueFile)) fs.rmSync(queueFile, { force: true });
      return;
    }
    const serialized = JSON.stringify(entries, null, 2);
    if (options.persistFile) {
      options.persistFile(queueFile, serialized);
      return;
    }
    fs.mkdirSync(path.dirname(queueFile), { recursive: true });
    const tmp = `${queueFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, serialized, { mode: 0o600 });
    fs.renameSync(tmp, queueFile);
  };

  const applyProtectionForEntries = (entries: PendingAccountCleanup[]): void => {
    for (const entry of entries) {
      if (entry.state === "cleanup_pending") {
        coordinator.markUserDeleted(entry.userId);
      } else {
        // Restore active deletion lock for pending / outcome_unknown before
        // accepting requests so new operations cannot race with reconciliation.
        coordinator.restoreDeletionLock(entry.userId);
      }
    }
  };

  const executeLocalCleanup = async (entry: PendingAccountCleanup): Promise<{ completed: boolean; error?: string }> => {
    // Only ever invoked once Auth deletion has been confirmed!
    coordinator.markUserDeleted(entry.userId);
    const errors: string[] = [];

    // 1. Delete ONLY owner-verified tokenStore entries. Never delete by provider
    //    account ID alone, and never remove entries owned by another user.
    if (options.tokenStore) {
      try {
        if (options.tokenStore.deleteByOwner) {
          await options.tokenStore.deleteByOwner(entry.userId);
        }
        for (const key of entry.tokenStoreKeys) {
          if (options.tokenStore.deleteIfOwnedBy) {
            const owner = options.tokenStore.getOwner?.(key);
            if (owner === null || owner === undefined) {
              // Legacy unowned entry: only remove if confirmed not shared.
              if (options.isLegacyKeyShared) {
                const shared = await options.isLegacyKeyShared(key, entry.userId).catch(() => true);
                if (shared) continue;
                await options.tokenStore.delete(key);
              }
              continue;
            }
            await options.tokenStore.deleteIfOwnedBy(key, entry.userId);
          }
        }
      } catch (err) {
        errors.push(sanitizeShortError(err));
      }
    }

    // 2. Delete user-owned local deployment records and logs (memory + disk).
    if (options.deploymentStore?.deleteByUserId) {
      try {
        const result = options.deploymentStore.deleteByUserId(entry.userId);
        if (result.errors.length > 0) errors.push(...result.errors);
      } catch (err) {
        errors.push(sanitizeShortError(err));
      }
    }

    // 3. Delete extracted project source folders owned by this user.
    const projResult = cleanupOwnedProjectFolders(projectsDir, entry.userId, entry.uploadedProjectIds);
    if (projResult.errors.length > 0) errors.push(...projResult.errors);

    // 4. Delete the saved file fingerprints of this user's projects.
    for (const id of entry.dashboardProjectIds.filter((id) => UUID.test(id))) {
      try {
        deleteFingerprint(options.dataDir, id);
      } catch (err) {
        errors.push(sanitizeShortError(err));
      }
    }

    if (errors.length === 0) return { completed: true };
    return { completed: false, error: errors[0] };
  };

  const persistAttempt = (target: PendingAccountCleanup, state: CleanupRecordState, error: string): void => {
    const latest = loadEntries();
    const updated: PendingAccountCleanup = {
      ...target,
      state,
      attempts: target.attempts + 1,
      lastAttemptAt: new Date().toISOString(),
      lastError: error,
    };
    saveEntries([...latest.filter((item) => item.userId !== target.userId), updated]);
  };

  return {
    enqueue(input) {
      const entries = loadEntries();
      const existing = entries.find((item) => item.userId === input.userId);
      const uniqueKeys = [...new Set([...(existing?.tokenStoreKeys ?? []), ...input.tokenStoreKeys])];
      const uniqueProjects = [
        ...new Set([
          ...(existing?.uploadedProjectIds ?? []),
          ...input.uploadedProjectIds.filter((id) => UUID.test(id)),
        ]),
      ];

      const record: PendingAccountCleanup = {
        userId: input.userId,
        state: input.state ?? existing?.state ?? "pending",
        tokenStoreKeys: uniqueKeys,
        uploadedProjectIds: uniqueProjects,
        dashboardProjectIds: [
          ...new Set([...(existing?.dashboardProjectIds ?? []), ...(input.dashboardProjectIds ?? []).filter((id) => UUID.test(id))]),
        ],
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        attempts: existing?.attempts ?? 0,
        lastAttemptAt: existing?.lastAttemptAt ?? null,
        lastError: existing?.lastError ?? null,
      };
      saveEntries([...entries.filter((item) => item.userId !== input.userId), record]);
      return record;
    },

    setState(userId, state, lastError = null) {
      const entries = loadEntries();
      const target = entries.find((item) => item.userId === userId);
      if (!target) return null;
      const updated: PendingAccountCleanup = {
        ...target,
        state,
        lastError: lastError ? sanitizeShortError(lastError) : target.lastError,
      };
      saveEntries([...entries.filter((item) => item.userId !== userId), updated]);
      return updated;
    },

    remove(userId) {
      const entries = loadEntries();
      saveEntries(entries.filter((item) => item.userId !== userId));
    },

    list() {
      return loadEntries();
    },

    async processOne(userId) {
      const entries = loadEntries();
      const target = entries.find((item) => item.userId === userId);
      if (!target) return { completed: true, outcome: "cleaned" };

      // Reconcile pending or outcome_unknown states against Supabase Auth first.
      // NEVER perform local cleanup based solely on a network error.
      if (target.state === "pending" || target.state === "outcome_unknown") {
        coordinator.restoreDeletionLock(userId);
        const status = await checkUserExists(userId);
        if (status === "exists") {
          // Deletion did not complete; remove intent and release lock so user is NOT locked out.
          const latest = loadEntries();
          saveEntries(latest.filter((item) => item.userId !== userId));
          coordinator.abortAccountDeletion(userId);
          return { completed: true, outcome: "restored_existing" };
        }
        if (status === "unknown") {
          // Keep deletion protection active and wait for next reconciliation.
          persistAttempt(target, "outcome_unknown", "Auth service unavailable during reconciliation.");
          return {
            completed: false,
            outcome: "still_unknown",
            error: "Could not confirm Auth account status yet; deletion protection remains active.",
          };
        }
        // status === "absent": transition durably to cleanup_pending before deleting local data.
        const latest = loadEntries();
        const transitioned: PendingAccountCleanup = { ...target, state: "cleanup_pending" };
        saveEntries([...latest.filter((item) => item.userId !== userId), transitioned]);
        coordinator.markUserDeleted(userId);
      }

      const result = await executeLocalCleanup({ ...target, state: "cleanup_pending" });
      const latest = loadEntries();
      if (result.completed) {
        saveEntries(latest.filter((item) => item.userId !== userId));
        return { completed: true, outcome: "cleaned" };
      }

      persistAttempt(target, "cleanup_pending", result.error ?? "Local cleanup incomplete.");
      return { completed: false, outcome: "cleanup_pending", error: result.error };
    },

    async processAll() {
      const entries = loadEntries();
      applyProtectionForEntries(entries);
      let processed = 0;
      let pending = 0;

      for (const entry of entries) {
        const res = await this.processOne(entry.userId);
        processed += 1;
        if (!res.completed) pending += 1;
      }
      return { processed, pending };
    },

    start(intervalMs = DEFAULT_RETRY_INTERVAL_MS) {
      // Restore locks synchronously BEFORE the server starts accepting requests.
      applyProtectionForEntries(loadEntries());
      void this.processAll().catch(() => {});
      const timer = setInterval(() => {
        void this.processAll().catch(() => {});
      }, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
