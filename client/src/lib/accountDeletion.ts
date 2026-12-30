export const DELETE_CONFIRM_WORD = "DELETE";
export const REAUTH_MAX_AGE_MS = 10 * 60 * 1000;
const PENDING_REAUTH_KEY = "ocd_pending_delete_reauth";

export type PendingReauthState = {
  expectedUserId: string;
  startedAtMs: number;
};

export function isDeleteConfirmationValid(raw: string): boolean {
  return raw === DELETE_CONFIRM_WORD;
}

export function verifyReauthUserMatch(
  pending: PendingReauthState | null,
  currentUserId: string | null | undefined,
  nowMs = Date.now(),
): { ok: true } | { ok: false; error: string } {
  if (!pending) {
    return { ok: false, error: "Reauthentication session expired. Start the verification step again." };
  }
  if (nowMs - pending.startedAtMs > REAUTH_MAX_AGE_MS || pending.startedAtMs > nowMs + 5_000) {
    return { ok: false, error: "Reauthentication timed out. Please verify your identity again." };
  }
  if (!currentUserId) {
    return { ok: false, error: "No active session found after verification. Please sign in again." };
  }
  if (pending.expectedUserId !== currentUserId) {
    return {
      ok: false,
      error:
        "You verified a different account than the one you started deleting. Deletion was blocked to protect both accounts.",
    };
  }
  return { ok: true };
}

export function savePendingReauth(expectedUserId: string): void {
  if (!expectedUserId) return;
  try {
    const payload: PendingReauthState = { expectedUserId, startedAtMs: Date.now() };
    window.sessionStorage.setItem(PENDING_REAUTH_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function getPendingReauth(): PendingReauthState | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_REAUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingReauthState>;
    if (typeof parsed.expectedUserId !== "string" || typeof parsed.startedAtMs !== "number") {
      return null;
    }
    return { expectedUserId: parsed.expectedUserId, startedAtMs: parsed.startedAtMs };
  } catch {
    return null;
  }
}

export function clearPendingReauth(): void {
  try {
    window.sessionStorage.removeItem(PENDING_REAUTH_KEY);
  } catch {
    // Ignore storage failures.
  }
}
