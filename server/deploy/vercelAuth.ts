import type { Request } from "express";
import { deletionCoordinator, type UserDeletionCoordinator } from "../auth/deletionLock.js";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import {
  getValidIntegrationAuth,
  pastedTokenKey,
  type IntegrationConfig,
} from "./integration.js";
import type { TokenStore } from "./tokenStore.js";

// Whose Vercel account a deploy goes to.
// Authenticated deployments resolve strictly from the authenticated user's
// persisted connection (never from a shared server token).

const VERCEL_OAUTH_TOKEN_URL = "https://api.vercel.com/v2/oauth/access_token";
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const REFRESH_TIMEOUT_MS = 15_000;

export type VercelAuth = {
  token: string;
  teamId?: string;
  hostingAccountId?: string;
  providerAccountId?: string | null;
  accountName?: string;
  // True when it is our own token, so cleanup is allowed to delete the project.
  ownedByServer: boolean;
};

export type VercelAuthResult = {
  auth: VercelAuth | null;
  error?: string;
  status?: "disconnected" | "expired" | "invalid";
};

export function serverVercelToken(): string | null {
  if (process.env.ALLOW_DEV_VERCEL_TOKEN !== "true") return null;
  return process.env.VERCEL_TOKEN?.trim() || null;
}

/**
 * Resolves a valid Vercel OAuth token from the authenticated user's persistent
 * encrypted hosting_accounts row in Supabase. Automatically refreshes expired
 * short-lived tokens under a per-user lock and marks the account expired/invalid
 * if credentials can no longer be used.
 */
export async function resolvePersistentVercelAuth(
  userId: string,
  hostingRepo: HostingAccountsRepository,
  config: IntegrationConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<VercelAuthResult> {
  const creds = await hostingRepo.getDecryptedCredentials(userId, "vercel");
  if (!creds) {
    const safe = await hostingRepo.getSafeAccount(userId, "vercel");
    if (safe?.status === "expired") {
      return {
        auth: null,
        status: "expired",
        error: safe.lastError ?? "Your Vercel connection expired. Reconnect Vercel in Connected Accounts.",
      };
    }
    if (safe?.status === "invalid") {
      return {
        auth: null,
        status: "invalid",
        error: safe.lastError ?? "Your Vercel credentials are no longer valid. Reconnect Vercel in Connected Accounts.",
      };
    }
    return { auth: null, status: "disconnected" };
  }

  const expiresMs = creds.account.tokenExpiresAt ? Date.parse(creds.account.tokenExpiresAt) : null;
  if (expiresMs === null || Date.now() < expiresMs - TOKEN_REFRESH_SKEW_MS) {
    void hostingRepo.touchLastUsed(userId, "vercel").catch(() => {});
    return {
      auth: {
        token: creds.accessToken,
        teamId: creds.account.teamId ?? undefined,
        hostingAccountId: creds.account.id,
        providerAccountId: creds.account.providerAccountId,
        accountName: creds.account.accountName,
        ownedByServer: false,
      },
    };
  }

  return hostingRepo.withRefreshLock(`${userId}:vercel`, async () => {
    const latest = await hostingRepo.getDecryptedCredentials(userId, "vercel");
    if (!latest) return { auth: null, status: "disconnected" as const };

    const latestExp = latest.account.tokenExpiresAt ? Date.parse(latest.account.tokenExpiresAt) : null;
    if (latestExp === null || Date.now() < latestExp - TOKEN_REFRESH_SKEW_MS) {
      void hostingRepo.touchLastUsed(userId, "vercel").catch(() => {});
      return {
        auth: {
          token: latest.accessToken,
          teamId: latest.account.teamId ?? undefined,
          hostingAccountId: latest.account.id,
          providerAccountId: latest.account.providerAccountId,
          accountName: latest.account.accountName,
          ownedByServer: false,
        },
      };
    }

    if (!latest.account.installationId) {
      await hostingRepo.markStatus(
        userId,
        "vercel",
        "expired",
        "Your Vercel connection expired. Reconnect Vercel in Connected Accounts.",
      );
      return {
        auth: null,
        status: "expired" as const,
        error: "Your Vercel connection expired. Reconnect Vercel in Connected Accounts.",
      };
    }

    // Best-effort cross-instance lease when migration 003 is applied.
    let leaseHeld = false;
    if (hostingRepo.tryAcquireRefreshLease) {
      leaseHeld = await hostingRepo.tryAcquireRefreshLease(userId, "vercel").catch(() => false);
      if (!leaseHeld) {
        // Another instance is refreshing right now; wait briefly and re-read.
        await new Promise((resolve) => setTimeout(resolve, 600));
        const after = await hostingRepo.getDecryptedCredentials(userId, "vercel");
        const afterExp = after?.account.tokenExpiresAt ? Date.parse(after.account.tokenExpiresAt) : null;
        if (after && (afterExp === null || Date.now() < afterExp - TOKEN_REFRESH_SKEW_MS)) {
          return {
            auth: {
              token: after.accessToken,
              teamId: after.account.teamId ?? undefined,
              hostingAccountId: after.account.id,
              providerAccountId: after.account.providerAccountId,
              accountName: after.account.accountName,
              ownedByServer: false,
            },
          };
        }
        return {
          auth: null,
          status: "expired" as const,
          error: "Your Vercel token refresh is already in progress. Please retry in a moment.",
        };
      }
    }

    try {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        installation_id: latest.account.installationId,
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetchImpl(VERCEL_OAUTH_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        await hostingRepo.markStatus(
          userId,
          "vercel",
          "expired",
          "Your Vercel token expired and could not be refreshed. Reconnect Vercel in Connected Accounts.",
        );
        return {
          auth: null,
          status: "expired" as const,
          error: "Your Vercel connection expired. Reconnect Vercel in Connected Accounts.",
        };
      }

      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        await hostingRepo.markStatus(
          userId,
          "vercel",
          "invalid",
          "Vercel did not return a valid refreshed token. Reconnect Vercel in Connected Accounts.",
        );
        return {
          auth: null,
          status: "invalid" as const,
          error: "Your Vercel credentials are invalid. Reconnect Vercel in Connected Accounts.",
        };
      }

      const nextExpiresAt =
        typeof data.expires_in === "number" ? Date.now() + data.expires_in * 1000 : null;
      const updated = await hostingRepo.updateTokens(userId, "vercel", {
        accessToken: data.access_token,
        tokenExpiresAt: nextExpiresAt,
      });
      void hostingRepo.touchLastUsed(userId, "vercel").catch(() => {});

      return {
        auth: {
          token: data.access_token,
          teamId: latest.account.teamId ?? undefined,
          hostingAccountId: updated?.id ?? latest.account.id,
          providerAccountId: updated?.providerAccountId ?? latest.account.providerAccountId,
          accountName: updated?.accountName ?? latest.account.accountName,
          ownedByServer: false,
        },
      };
    } catch {
      return {
        auth: null,
        status: "expired" as const,
        error: "Could not refresh your Vercel connection right now. Try again or reconnect Vercel.",
      };
    } finally {
      if (leaseHeld && hostingRepo.releaseRefreshLease) {
        await hostingRepo.releaseRefreshLease(userId, "vercel").catch(() => {});
      }
    }
  });
}

/**
 * Resolves Vercel credentials strictly for an authenticated OneClick Deploy user.
 * Never falls back to a shared server VERCEL_TOKEN so user isolation cannot be bypassed.
 */
export async function resolveVercelAuthForUser(
  req: Request,
  userId: string,
  tokenStore: TokenStore | undefined,
  hostingRepo: HostingAccountsRepository | undefined,
  config: IntegrationConfig,
  fetchImpl?: typeof fetch,
  coordinator: UserDeletionCoordinator = deletionCoordinator,
): Promise<VercelAuthResult> {
  if (coordinator.isUserDeletingOrDeleted(userId)) {
    return {
      auth: null,
      status: "disconnected",
      error: "Account deletion is currently in progress or complete.",
    };
  }
  if (req.session?.vercelOwnerUserId && coordinator.isUserDeleted(req.session.vercelOwnerUserId)) {
    delete req.session.vercel;
    delete req.session.vercelOwnerUserId;
    return { auth: null, status: "disconnected" };
  }
  if (hostingRepo?.isConfigured()) {
    return resolvePersistentVercelAuth(userId, hostingRepo, config, fetchImpl);
  }

  // Fallback for local dev/tests when persistent hosting_accounts DB is not configured.
  // Still enforces strict per-user session ownership and NEVER uses a shared server token.
  if (req.session?.vercelOwnerUserId && req.session.vercelOwnerUserId !== userId) {
    return {
      auth: null,
      status: "invalid",
      error: "The connected Vercel account belongs to another signed-in user. Reconnect your own Vercel account.",
    };
  }

  if (tokenStore && config.allowPastedToken && req.sessionID) {
    const pasted = await tokenStore.get(pastedTokenKey(req.sessionID));
    if (pasted?.accessToken) {
      return { auth: { token: pasted.accessToken, ownedByServer: false } };
    }
  }

  const connected = req.session?.vercel;
  if (tokenStore && connected) {
    const found = await getValidIntegrationAuth(connected.sessionKey, tokenStore, config);
    if (!found) {
      return {
        auth: null,
        status: "expired",
        error: "Your Vercel connection expired. Click Connect Vercel to reconnect.",
      };
    }
    return { auth: { token: found.token, teamId: found.teamId ?? undefined, ownedByServer: false } };
  }

  return { auth: null, status: "disconnected" };
}

/** Legacy helper preserved for unauthenticated compatibility and existing tests. */
export async function resolveVercelAuth(
  req: Request,
  tokenStore: TokenStore | undefined,
  config: IntegrationConfig,
): Promise<VercelAuthResult> {
  if (tokenStore && config.allowPastedToken && req.sessionID) {
    const pasted = await tokenStore.get(pastedTokenKey(req.sessionID));
    if (pasted?.accessToken) return { auth: { token: pasted.accessToken, ownedByServer: false } };
  }

  const connected = req.session?.vercel;
  if (tokenStore && connected) {
    const found = await getValidIntegrationAuth(connected.sessionKey, tokenStore, config);
    if (!found) return { auth: null, error: "Your Vercel connection expired. Click Connect Vercel to reconnect." };
    return { auth: { token: found.token, teamId: found.teamId ?? undefined, ownedByServer: false } };
  }

  const token = serverVercelToken();
  return { auth: token ? { token, teamId: process.env.VERCEL_TEAM_ID?.trim() || undefined, ownedByServer: true } : null };
}
