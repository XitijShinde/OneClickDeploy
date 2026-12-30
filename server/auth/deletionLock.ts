/**
 * Single-instance per-user coordinator that prevents races between account
 * deletion and any deployment, redeployment, project mutation, hosting change,
 * OAuth callback, or background worker write.
 *
 * Limitation:
 *   This lock lives in Node.js process memory. It protects the current
 *   single-instance deployment architecture; multi-instance production scaling
 *   must move this coordinator to Postgres or Redis (Phase 4).
 */
export type UserDeletionCoordinator = {
  tryBeginUserOperation(userId: string): (() => void) | null;
  tryBeginAccountDeletion(userId: string): boolean;
  abortAccountDeletion(userId: string): void;
  restoreDeletionLock(userId: string): void;
  markUserDeleted(userId: string): void;
  isUserDeleting(userId: string): boolean;
  isUserDeleted(userId: string): boolean;
  isUserDeletingOrDeleted(userId: string): boolean;
  getActiveOperationCount(userId: string): number;
};

export function createUserDeletionCoordinator(): UserDeletionCoordinator {
  const activeOps = new Map<string, number>();
  const deletingUsers = new Set<string>();
  const deletedUsers = new Set<string>();

  return {
    tryBeginUserOperation(userId: string): (() => void) | null {
      if (!userId || deletingUsers.has(userId) || deletedUsers.has(userId)) {
        return null;
      }
      activeOps.set(userId, (activeOps.get(userId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = (activeOps.get(userId) ?? 1) - 1;
        if (next <= 0) activeOps.delete(userId);
        else activeOps.set(userId, next);
      };
    },

    tryBeginAccountDeletion(userId: string): boolean {
      if (!userId || deletingUsers.has(userId) || deletedUsers.has(userId)) {
        return false;
      }
      if ((activeOps.get(userId) ?? 0) > 0) {
        return false;
      }
      deletingUsers.add(userId);
      return true;
    },

    abortAccountDeletion(userId: string): void {
      deletingUsers.delete(userId);
    },

    restoreDeletionLock(userId: string): void {
      if (!userId || deletedUsers.has(userId)) return;
      deletingUsers.add(userId);
    },

    markUserDeleted(userId: string): void {
      if (!userId) return;
      deletingUsers.delete(userId);
      deletedUsers.add(userId);
    },

    isUserDeleting(userId: string): boolean {
      return deletingUsers.has(userId);
    },

    isUserDeleted(userId: string): boolean {
      return deletedUsers.has(userId);
    },

    isUserDeletingOrDeleted(userId: string): boolean {
      return deletingUsers.has(userId) || deletedUsers.has(userId);
    },

    getActiveOperationCount(userId: string): number {
      return activeOps.get(userId) ?? 0;
    },
  };
}

export const deletionCoordinator = createUserDeletionCoordinator();
