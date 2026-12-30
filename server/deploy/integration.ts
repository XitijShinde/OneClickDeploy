import crypto from "node:crypto";
import express, { Router, type Request } from "express";
import { deletionCoordinator, type UserDeletionCoordinator } from "../auth/deletionLock.js";
import { createRequireAuth, extractBearerToken, type VerifyTokenFn } from "../auth/middleware.js";
import { verifySupabaseToken } from "../auth/supabase.js";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import { createSupabaseOAuthNonceStore, type OAuthNonceStore } from "../db/oauthNonces.js";
import type { TokenStore } from "./tokenStore.js";

const VERCEL_INTEGRATION_INSTALL_BASE = "https://vercel.com/integrations";
const VERCEL_OAUTH_TOKEN_URL = "https://api.vercel.com/v2/oauth/access_token";
const VERCEL_USER_URL = "https://api.vercel.com/v2/user";
const VERCEL_TEAMS_URL = "https://api.vercel.com/v2/teams";
const VERCEL_CONFIG_DELETE_BASE = "https://api.vercel.com/v1/integrations/configuration";

const STATE_COOKIE_NAME = "ocd_vercel_install";
const STATE_COOKIE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const PASTED_TOKEN_PREFIX = "pasted:";
const OAUTH_FETCH_TIMEOUT_MS = 15_000;
const ALLOWED_RETURN_PATHS = new Set(["/", "/dashboard/accounts", "/dashboard"]);

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OAUTH_FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function safeReturnPath(raw: string | undefined): string {
  if (!raw || !ALLOWED_RETURN_PATHS.has(raw)) return "/";
  return raw;
}

export type VercelSession = {
  sessionKey: string;
  accountName: string;
  isTeam: boolean;
  teamId: string | null;
  installationId: string | null;
};

declare module "express-session" {
  interface SessionData {
    vercel?: VercelSession;
  }
}

export type IntegrationConfig = {
  clientId: string;
  clientSecret: string;
  slug: string;
  appUrl: string;
  cookieSecret: string;
  isProduction: boolean;
  allowPastedToken: boolean;
};

export type IntegrationRouterOptions = {
  tokenStore: TokenStore;
  hostingRepo?: HostingAccountsRepository;
  nonceStore?: OAuthNonceStore;
  getConfig?: () => IntegrationConfig;
  verifyToken?: VerifyTokenFn;
  coordinator?: UserDeletionCoordinator;
};

type InstallStatePayload = {
  state: string;
  nonce: string;
  userId: string | null;
  exp: number;
};

type AccessTokenResponse = {
  access_token?: string;
  token_type?: string;
  installation_id?: string;
  user_id?: string;
  team_id?: string | null;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

export function readIntegrationConfigFromEnv(): IntegrationConfig {
  return {
    clientId: process.env.VERCEL_INTEGRATION_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.VERCEL_INTEGRATION_CLIENT_SECRET?.trim() ?? "",
    slug: process.env.VERCEL_INTEGRATION_SLUG?.trim() ?? "",
    appUrl: (process.env.APP_URL?.trim() || "http://localhost:5173").replace(/\/+$/, ""),
    cookieSecret: process.env.SESSION_SECRET?.trim() ?? "",
    isProduction: process.env.NODE_ENV === "production",
    allowPastedToken: process.env.ALLOW_PASTED_TOKEN === "true",
  };
}

function getCallbackUri(appUrl: string): string {
  return `${appUrl}/api/integrations/vercel/callback`;
}

function signState(payload: InstallStatePayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifySignedState(raw: string, secret: string): InstallStatePayload | null {
  const parts = raw.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as InstallStatePayload;
    if (!parsed.state || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.slice(0, eqIdx).trim() === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return undefined;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

async function fetchAccountMeta(
  accessToken: string,
  teamId: string | null,
): Promise<{ label: string; accountId: string | null }> {
  if (teamId) {
    try {
      const res = await fetchWithTimeout(`${VERCEL_TEAMS_URL}/${encodeURIComponent(teamId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const team = (await res.json()) as { id?: string; name?: string; slug?: string };
        return {
          label: team.name || team.slug || "Vercel team",
          accountId: typeof team.id === "string" ? team.id : teamId,
        };
      }
    } catch {
      // Fallback below
    }
    return { label: "Vercel team", accountId: teamId };
  }

  try {
    const res = await fetchWithTimeout(VERCEL_USER_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      const data = (await res.json()) as {
        user?: { id?: string; uid?: string; name?: string; username?: string; email?: string };
      };
      return {
        label:
          data.user?.name ||
          data.user?.username ||
          data.user?.email ||
          "Personal account",
        accountId:
          typeof data.user?.id === "string"
            ? data.user.id
            : typeof data.user?.uid === "string"
              ? data.user.uid
              : null,
      };
    }
  } catch {
    // Fallback below
  }
  return { label: "Personal account", accountId: null };
}

export function pastedTokenKey(sessionId: string): string {
  return `${PASTED_TOKEN_PREFIX}${sessionId}`;
}

/**
 * Return a valid Vercel integration access token (and teamId if team-scoped).
 * If the token is short-lived and expired, requests a fresh one via client_credentials.
 */
export async function getValidIntegrationAuth(
  sessionKey: string,
  tokenStore: TokenStore,
  config: IntegrationConfig,
): Promise<{ token: string; teamId: string | null } | null> {
  const current = await tokenStore.get(sessionKey);
  if (!current) return null;

  if (current.expiresAt === null || Date.now() < current.expiresAt - TOKEN_REFRESH_SKEW_MS) {
    return { token: current.accessToken, teamId: current.teamId };
  }

  if (!current.installationId) {
    return null;
  }

  return tokenStore.withRefreshLock(sessionKey, async () => {
    const latest = await tokenStore.get(sessionKey);
    if (!latest) return null;

    if (latest.expiresAt === null || Date.now() < latest.expiresAt - TOKEN_REFRESH_SKEW_MS) {
      return { token: latest.accessToken, teamId: latest.teamId };
    }

    if (!latest.installationId) return null;

    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: config.clientId,
      client_secret: config.clientSecret,
      installation_id: latest.installationId,
    });

    const res = await fetch(VERCEL_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!res.ok) {
      await tokenStore.delete(sessionKey);
      return null;
    }

    const data = (await res.json()) as AccessTokenResponse;
    if (!data.access_token) {
      await tokenStore.delete(sessionKey);
      return null;
    }

    const expiresAt =
      typeof data.expires_in === "number" ? Date.now() + data.expires_in * 1000 : null;

    await tokenStore.set(sessionKey, {
      accessToken: data.access_token,
      installationId: latest.installationId,
      teamId: latest.teamId,
      expiresAt,
    });

    return { token: data.access_token, teamId: latest.teamId };
  });
}

export function createIntegrationRouter(options: IntegrationRouterOptions): Router {
  const getConfig = options.getConfig ?? readIntegrationConfigFromEnv;
  const verifyToken = options.verifyToken ?? verifySupabaseToken;
  const requireAuth = createRequireAuth({ verifyToken });
  const hostingRepo = options.hostingRepo;
  const nonceStore = options.nonceStore ?? createSupabaseOAuthNonceStore();
  const coordinator = options.coordinator ?? deletionCoordinator;
  const router = Router();
  router.use(express.json({ limit: "16kb" }));

  router.get("/integrations/vercel/install", (req, res) => {
    const config = getConfig();
    if (!config.clientId || !config.clientSecret || !config.slug || !config.cookieSecret) {
      res.status(500).json({ error: "Vercel integration is not configured on the server." });
      return;
    }

    const state = crypto.randomBytes(24).toString("base64url");
    const nonce = crypto.randomBytes(16).toString("base64url");
    const userId = req.session?.pendingVercelUserId ?? null;
    const cookieVal = signState(
      { state, nonce, userId, exp: Date.now() + STATE_COOKIE_TTL_MS },
      config.cookieSecret,
    );

    res.cookie(STATE_COOKIE_NAME, cookieVal, {
      httpOnly: true,
      sameSite: "lax",
      secure: config.isProduction,
      maxAge: STATE_COOKIE_TTL_MS,
      path: "/api/integrations/vercel",
    });

    const installUrl = new URL(
      `${VERCEL_INTEGRATION_INSTALL_BASE}/${encodeURIComponent(config.slug)}/new`,
    );
    installUrl.searchParams.set("state", state);

    res.redirect(installUrl.toString());
  });

  router.get("/integrations/vercel/callback", async (req, res) => {
    const config = getConfig();
    if (!config.clientId || !config.clientSecret || !config.cookieSecret) {
      res.status(500).json({ error: "Vercel integration is not configured on the server." });
      return;
    }

    const rawCookie = parseCookie(req, STATE_COOKIE_NAME);
    res.clearCookie(STATE_COOKIE_NAME, { path: "/api/integrations/vercel" });
    const returnPath = safeReturnPath(req.session?.pendingVercelReturnTo);

    if (typeof req.query.error === "string") {
      if (req.session) {
        delete req.session.pendingVercelUserId;
        delete req.session.pendingVercelReturnTo;
      }
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}${returnPath}?vercel_error=cancelled`);
        return;
      }
      res.status(400).json({ error: "Vercel connection was cancelled or denied." });
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const parsedCookie = rawCookie ? verifySignedState(rawCookie, config.cookieSecret) : null;

    // Reject missing, tampered, expired, mismatched, or already-consumed OAuth state.
    // Fail closed if nonce storage encounters an unexpected database error.
    let alreadyConsumed = false;
    if (parsedCookie?.nonce && nonceStore.hasConsumed) {
      try {
        alreadyConsumed = await nonceStore.hasConsumed(parsedCookie.nonce);
      } catch {
        if (req.session) {
          delete req.session.pendingVercelUserId;
          delete req.session.pendingVercelReturnTo;
        }
        if (req.headers.accept?.includes("text/html")) {
          res.redirect(`${config.appUrl}${returnPath}?vercel_error=state`);
          return;
        }
        res.status(503).json({
          error: "Could not verify Vercel callback state right now. Please try connecting again.",
        });
        return;
      }
    }
    if (
      !code ||
      !state ||
      !parsedCookie ||
      !timingSafeEqualString(state, parsedCookie.state) ||
      alreadyConsumed
    ) {
      if (req.session) {
        delete req.session.pendingVercelUserId;
        delete req.session.pendingVercelReturnTo;
      }
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}${returnPath}?vercel_error=state`);
        return;
      }
      res.status(400).json({ error: "Invalid or expired Vercel connection state. Please try again." });
      return;
    }

    // Bind callback to the exact initiating authenticated user to prevent cross-user hijacking.
    const sessionPendingUser = req.session?.pendingVercelUserId ?? null;
    if (parsedCookie.userId && (!sessionPendingUser || !timingSafeEqualString(parsedCookie.userId, sessionPendingUser))) {
      if (req.session) {
        delete req.session.pendingVercelUserId;
        delete req.session.pendingVercelReturnTo;
      }
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}/?vercel_error=forbidden`);
        return;
      }
      res.status(403).json({ error: "Vercel authorization did not match the initiating user session." });
      return;
    }

    // Atomically consume the single-use nonce (backed by public.oauth_nonces when migrated).
    if (parsedCookie.nonce) {
      let fresh = false;
      try {
        fresh = await nonceStore.consume({
          nonce: parsedCookie.nonce,
          userId: parsedCookie.userId ?? sessionPendingUser,
          provider: "vercel",
          expiresAtMs: parsedCookie.exp,
        });
      } catch {
        if (req.session) {
          delete req.session.pendingVercelUserId;
          delete req.session.pendingVercelReturnTo;
        }
        if (req.headers.accept?.includes("text/html")) {
          res.redirect(`${config.appUrl}${returnPath}?vercel_error=state`);
          return;
        }
        res.status(503).json({ error: "Could not verify Vercel callback state. Please try again." });
        return;
      }
      if (!fresh) {
        if (req.session) {
          delete req.session.pendingVercelUserId;
          delete req.session.pendingVercelReturnTo;
        }
        if (req.headers.accept?.includes("text/html")) {
          res.redirect(`${config.appUrl}${returnPath}?vercel_error=state`);
          return;
        }
        res.status(400).json({ error: "Invalid or expired Vercel connection state. Please try again." });
        return;
      }
    }

    const callbackConfigId =
      typeof req.query.configurationId === "string" && req.query.configurationId.trim()
        ? req.query.configurationId.trim()
        : null;

    const exchangeCode = async (includeRedirectUri: boolean) => {
      const params = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
      });
      if (includeRedirectUri) {
        params.set("redirect_uri", getCallbackUri(config.appUrl));
      }
      return fetchWithTimeout(VERCEL_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
    };

    let tokenRes: Response;
    try {
      tokenRes = await exchangeCode(true);
      if (!tokenRes.ok) {
        tokenRes = await exchangeCode(false);
      }
      if (!tokenRes.ok && callbackConfigId) {
        // New Vercel integrations issue short-lived tokens via client_credentials + installation_id.
        const ccBody = new URLSearchParams({
          grant_type: "client_credentials",
          client_id: config.clientId,
          client_secret: config.clientSecret,
          installation_id: callbackConfigId,
        });
        tokenRes = await fetchWithTimeout(VERCEL_OAUTH_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: ccBody.toString(),
        });
      }
    } catch {
      if (req.session) {
        delete req.session.pendingVercelUserId;
        delete req.session.pendingVercelReturnTo;
      }
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}${returnPath}?vercel_error=failed`);
        return;
      }
      res.status(504).json({ error: "Vercel took too long to respond while connecting your account. Please try again." });
      return;
    }

    if (!tokenRes.ok) {
      const errBody = (await tokenRes.json().catch(() => null)) as {
        error?: string;
      } | null;
      // Log only safe metadata — never secrets, tokens, codes, or raw descriptions.
      console.warn("Vercel token exchange failed:", {
        status: tokenRes.status,
        error: typeof errBody?.error === "string" ? errBody.error.slice(0, 80) : "unknown",
        hasConfigId: Boolean(req.query.configurationId),
      });
      if (req.session) delete req.session.pendingVercelUserId;
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}/?vercel_error=failed`);
        return;
      }
      res.status(401).json({
        error: "Could not finish connecting your Vercel account. Please try again.",
      });
      return;
    }

    const tokenData = (await tokenRes.json()) as AccessTokenResponse;
    if (!tokenData.access_token) {
      if (req.session) delete req.session.pendingVercelUserId;
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}/?vercel_error=failed`);
        return;
      }
      res.status(401).json({ error: "Vercel did not return an access token." });
      return;
    }

    const installationId =
      tokenData.installation_id ??
      (typeof req.query.configurationId === "string" ? req.query.configurationId : null);
    const teamId =
      tokenData.team_id ??
      (typeof req.query.teamId === "string" && req.query.teamId ? req.query.teamId : null);
    const boundUserId = parsedCookie.userId ?? sessionPendingUser;
    // Coordinate with account deletion before mutating hosting_accounts,
    // tokenStore, or session state.
    const releaseUserOp = boundUserId ? coordinator.tryBeginUserOperation(boundUserId) : () => {};
    if (!releaseUserOp) {
      if (req.session) {
        delete req.session.pendingVercelUserId;
        delete req.session.pendingVercelReturnTo;
      }
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}${returnPath}?vercel_error=deleting`);
        return;
      }
      res.status(409).json({
        error: "Account deletion is currently in progress.",
        code: "account_deletion_in_progress",
      });
      return;
    }

    try {
      const baseSessionKey = installationId || tokenData.user_id || crypto.randomUUID();
      const sessionKey = boundUserId ? `user:${boundUserId}:${baseSessionKey}` : baseSessionKey;
      const expiresAt =
        typeof tokenData.expires_in === "number" ? Date.now() + tokenData.expires_in * 1000 : null;

      const { label: accountName, accountId: fetchedAccountId } = await fetchAccountMeta(
        tokenData.access_token,
        teamId,
      );
      const providerAccountId = fetchedAccountId ?? tokenData.user_id ?? teamId ?? null;

      // Persist encrypted credentials in Supabase when configured and bound to a user.
      if (boundUserId && hostingRepo?.isConfigured()) {
        try {
          await hostingRepo.upsertConnectedAccount({
            userId: boundUserId,
            provider: "vercel",
            providerAccountId,
            accountName,
            installationId,
            teamId,
            isTeam: Boolean(teamId),
            accessToken: tokenData.access_token,
            tokenExpiresAt: expiresAt,
          });
        } catch {
          console.error("Failed to persist Vercel connection in Supabase.");
          if (req.session) delete req.session.pendingVercelUserId;
          if (req.headers.accept?.includes("text/html")) {
            res.redirect(`${config.appUrl}/?vercel_error=storage`);
            return;
          }
          res.status(500).json({ error: "Connected to Vercel, but could not save the connection securely." });
          return;
        }
      }

      await options.tokenStore.set(sessionKey, {
        accessToken: tokenData.access_token,
        installationId,
        teamId,
        expiresAt,
        ...(boundUserId ? { ownerUserId: boundUserId } : {}),
      });

      req.session.vercel = {
        sessionKey,
        accountName,
        isTeam: Boolean(teamId),
        teamId,
        installationId,
      };
      if (boundUserId) {
        req.session.vercelOwnerUserId = boundUserId;
      }
      delete req.session.pendingVercelUserId;
      delete req.session.pendingVercelReturnTo;
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => (err ? reject(err) : resolve()));
      });

      res.redirect(`${config.appUrl}${returnPath}`);
    } finally {
      releaseUserOp();
    }
  });

  router.get("/me", async (req, res) => {
    const config = getConfig();
    // Whether "Connect Vercel" can work at all on this server.
    const canConnect = Boolean(config.clientId && config.clientSecret && config.slug && config.cookieSecret);

    // If caller provides a Supabase Bearer token and persistent hosting storage
    // is enabled, resolve strictly from the user's database record (never from
    // another user's session or a shared server token).
    const bearer = extractBearerToken(req);
    const authUser = bearer ? await verifyToken(bearer) : null;

    if (authUser && hostingRepo?.isConfigured()) {
      try {
        const account = await hostingRepo.getSafeAccount(authUser.id, "vercel");
        if (account?.status === "connected") {
          res.json({
            connected: true,
            accountName: account.accountName,
            isTeam: account.isTeam,
            teamId: account.teamId,
            status: "connected",
            canConnect,
            allowPastedToken: config.allowPastedToken,
          });
          return;
        }
        res.json({
          connected: false,
          status: account?.status ?? "disconnected",
          ...(account?.accountName ? { accountName: account.accountName } : {}),
          ...(account?.lastError ? { error: account.lastError } : {}),
          canConnect,
          allowPastedToken: config.allowPastedToken,
        });
        return;
      } catch {
        res.json({
          connected: false,
          status: "disconnected",
          error: "Could not check your saved Vercel connection right now.",
          canConnect,
          allowPastedToken: config.allowPastedToken,
        });
        return;
      }
    }

    // If the session references a deleted user, purge residual Vercel session
    // fields immediately so old browser sessions cannot expose or reuse them.
    if (req.session?.vercelOwnerUserId && coordinator.isUserDeleted(req.session.vercelOwnerUserId)) {
      delete req.session.vercel;
      delete req.session.vercelOwnerUserId;
      delete req.session.pendingVercelUserId;
      delete req.session.pendingVercelReturnTo;
      req.session.save(() => {});
    }

    // If this Vercel session is bound to a OneClick Deploy user, never expose
    // or reuse it for a different user or an unauthenticated caller.
    let ownedByAnotherUser = false;
    if (req.session?.vercelOwnerUserId && (!authUser || authUser.id !== req.session.vercelOwnerUserId)) {
      ownedByAnotherUser = true;
    }

    const vercel = ownedByAnotherUser ? undefined : req.session?.vercel;
    const pasted =
      !ownedByAnotherUser && config.allowPastedToken && req.sessionID
        ? await options.tokenStore.get(pastedTokenKey(req.sessionID))
        : undefined;

    if (!vercel && !pasted) {
      res.json({
        connected: false,
        canConnect,
        allowPastedToken: config.allowPastedToken,
      });
      return;
    }

    res.json({
      connected: true,
      accountName: vercel?.accountName ?? "Personal token",
      isTeam: vercel?.isTeam ?? false,
      teamId: vercel?.teamId ?? null,
      canConnect,
      allowPastedToken: config.allowPastedToken,
    });
  });

  router.post("/integrations/vercel/disconnect", async (req, res) => {
    const bearer = extractBearerToken(req);
    const authUser = bearer ? await verifyToken(bearer) : null;
    // Authenticated callers default to local disconnect unless they explicitly
    // request provider-side revocation; legacy unauthenticated callers keep
    // their previous behavior when revokeAtProvider is omitted.
    const revokeAtProvider =
      req.body?.revokeAtProvider === undefined
        ? !authUser
        : Boolean(req.body?.revokeAtProvider);

    let providerRevoked = false;
    let providerRevokeNote: string | undefined;

    if (authUser && hostingRepo?.isConfigured()) {
      const creds = await hostingRepo.getDecryptedCredentials(authUser.id, "vercel").catch(() => null);
      if (revokeAtProvider && creds?.account.installationId && creds.accessToken) {
        try {
          const url = new URL(
            `${VERCEL_CONFIG_DELETE_BASE}/${encodeURIComponent(creds.account.installationId)}`,
          );
          if (creds.account.teamId) url.searchParams.set("teamId", creds.account.teamId);
          const delRes = await fetchWithTimeout(url.toString(), {
            method: "DELETE",
            headers: { Authorization: `Bearer ${creds.accessToken}` },
          });
          providerRevoked = delRes.ok || delRes.status === 404;
          if (!providerRevoked) {
            providerRevokeNote = "Local connection removed, but Vercel did not confirm provider-side revocation.";
          }
        } catch {
          providerRevokeNote = "Local connection removed, but Vercel could not be reached for revocation.";
        }
      } else if (revokeAtProvider) {
        providerRevokeNote = "Local connection removed; no active installation token was available to revoke on Vercel.";
      }
      await hostingRepo.disconnectAccount(authUser.id, "vercel").catch(() => {});
    }

    const vercel = req.session?.vercel;
    const ownerMatchesCaller =
      !req.session?.vercelOwnerUserId ||
      (authUser !== null && req.session.vercelOwnerUserId === authUser.id);
    if (vercel && ownerMatchesCaller) {
      const stored = await options.tokenStore.get(vercel.sessionKey);
      if (revokeAtProvider && !providerRevoked && vercel.installationId && stored?.accessToken) {
        try {
          const url = new URL(
            `${VERCEL_CONFIG_DELETE_BASE}/${encodeURIComponent(vercel.installationId)}`,
          );
          if (vercel.teamId) url.searchParams.set("teamId", vercel.teamId);
          const delRes = await fetchWithTimeout(url.toString(), {
            method: "DELETE",
            headers: { Authorization: `Bearer ${stored.accessToken}` },
          });
          providerRevoked = delRes.ok || delRes.status === 404;
        } catch {
          // Best-effort uninstall; always clear local session and token.
        }
      }
      if (authUser && options.tokenStore.deleteIfOwnedBy && options.tokenStore.getOwner?.(vercel.sessionKey) !== undefined) {
        const owner = options.tokenStore.getOwner(vercel.sessionKey);
        if (owner === authUser.id || owner === null) {
          await options.tokenStore.delete(vercel.sessionKey);
        }
      } else {
        await options.tokenStore.delete(vercel.sessionKey);
      }
    }

    if (req.sessionID && ownerMatchesCaller) {
      const pastedKey = pastedTokenKey(req.sessionID);
      if (authUser && options.tokenStore.getOwner?.(pastedKey) && options.tokenStore.getOwner(pastedKey) !== authUser.id) {
        // Never delete a pasted token owned by another user.
      } else {
        await options.tokenStore.delete(pastedKey);
      }
    }

    // Clear ONLY Vercel-specific session fields so unrelated session data
    // (such as uploadedProjectIds) is preserved.
    if (req.session) {
      if (ownerMatchesCaller) {
        delete req.session.vercel;
        delete req.session.vercelOwnerUserId;
      }
      delete req.session.pendingVercelUserId;
      delete req.session.pendingVercelReturnTo;
      await new Promise<void>((resolve) => req.session.save(() => resolve()));
    }

    res.json({
      ok: true,
      localDisconnected: true,
      providerRevoked,
      ...(providerRevokeNote ? { providerRevokeNote } : {}),
    });
  });

  // Developer-only fallback when ALLOW_PASTED_TOKEN=true (requires auth).
  router.post("/integrations/vercel/token", requireAuth, async (req, res) => {
    const config = getConfig();
    if (!config.allowPastedToken) {
      res.status(403).json({ error: "Pasted tokens are disabled." });
      return;
    }

    const raw = req.body?.token;
    const token = typeof raw === "string" ? raw.trim() : "";
    if (!token || token.length < 10 || token.length > 500 || /\s/.test(token)) {
      res.status(400).json({ error: "Enter a valid Vercel token." });
      return;
    }

    const releaseUserOp = coordinator.tryBeginUserOperation(req.authUser!.id);
    if (!releaseUserOp) {
      res.status(409).json({
        error: "Account deletion is currently in progress.",
        code: "account_deletion_in_progress",
      });
      return;
    }

    try {
      // With a database, deploys read only the user's saved account, so the token
      // is checked with Vercel and saved there (encrypted), like Connect Vercel.
      if (hostingRepo?.isConfigured()) {
        const { label, accountId } = await fetchAccountMeta(token, null);
        if (!accountId) {
          res.status(400).json({ error: "Vercel didn't accept that token. Check it and try again." });
          return;
        }
        try {
          await hostingRepo.upsertConnectedAccount({
            userId: req.authUser!.id,
            provider: "vercel",
            providerAccountId: accountId,
            accountName: label,
            installationId: null,
            teamId: null,
            isTeam: false,
            accessToken: token,
            tokenExpiresAt: null,
          });
        } catch {
          res.status(500).json({ error: "We couldn't save your Vercel token securely. Please try again." });
          return;
        }
        res.json({ ok: true });
        return;
      }

      req.session.vercel = {
        sessionKey: pastedTokenKey(req.sessionID),
        accountName: "Personal token",
        isTeam: false,
        teamId: null,
        installationId: null,
      };
      req.session.vercelOwnerUserId = req.authUser!.id;
      await options.tokenStore.set(pastedTokenKey(req.sessionID), {
        accessToken: token,
        installationId: null,
        teamId: null,
        expiresAt: null,
        ownerUserId: req.authUser!.id,
      });
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => (err ? reject(err) : resolve()));
      });
      res.json({ ok: true });
    } finally {
      releaseUserOp();
    }
  });

  return router;
}
