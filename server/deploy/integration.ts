import crypto from "node:crypto";
import express, { Router, type Request } from "express";
import { extractBearerToken, type VerifyTokenFn } from "../auth/middleware.js";
import { verifySupabaseToken } from "../auth/supabase.js";
import type { TokenStore } from "./tokenStore.js";
import { serverVercelToken } from "./vercelAuth.js";

const VERCEL_INTEGRATION_INSTALL_BASE = "https://vercel.com/integrations";
const VERCEL_OAUTH_TOKEN_URL = "https://api.vercel.com/v2/oauth/access_token";
const VERCEL_USER_URL = "https://api.vercel.com/v2/user";
const VERCEL_TEAMS_URL = "https://api.vercel.com/v2/teams";
const VERCEL_CONFIG_DELETE_BASE = "https://api.vercel.com/v1/integrations/configuration";

const STATE_COOKIE_NAME = "ocd_vercel_install";
const STATE_COOKIE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const PASTED_TOKEN_PREFIX = "pasted:";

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
  getConfig?: () => IntegrationConfig;
  verifyToken?: VerifyTokenFn;
};

type InstallStatePayload = {
  state: string;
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

async function fetchAccountLabel(
  accessToken: string,
  teamId: string | null,
): Promise<string> {
  if (teamId) {
    try {
      const res = await fetch(`${VERCEL_TEAMS_URL}/${encodeURIComponent(teamId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const team = (await res.json()) as { name?: string; slug?: string };
        if (team.name) return team.name;
        if (team.slug) return team.slug;
      }
    } catch {
      // Fallback below
    }
    return "Vercel team";
  }

  try {
    const res = await fetch(VERCEL_USER_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      const data = (await res.json()) as {
        user?: { name?: string; username?: string; email?: string };
      };
      return (
        data.user?.name ||
        data.user?.username ||
        data.user?.email ||
        "Personal account"
      );
    }
  } catch {
    // Fallback below
  }
  return "Personal account";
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
  const router = Router();
  router.use(express.json({ limit: "16kb" }));

  router.get("/integrations/vercel/install", (_req, res) => {
    const config = getConfig();
    if (!config.clientId || !config.clientSecret || !config.slug || !config.cookieSecret) {
      res.status(500).json({ error: "Vercel integration is not configured on the server." });
      return;
    }

    const state = crypto.randomBytes(24).toString("base64url");
    const cookieVal = signState(
      { state, exp: Date.now() + STATE_COOKIE_TTL_MS },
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

    if (typeof req.query.error === "string") {
      if (req.session) {
        delete req.session.pendingVercelUserId;
      }
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}/?vercel_error=cancelled`);
        return;
      }
      res.status(400).json({ error: "Vercel connection was cancelled or denied." });
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const parsedCookie = rawCookie ? verifySignedState(rawCookie, config.cookieSecret) : null;

    if (!code || !state || !parsedCookie || !timingSafeEqualString(state, parsedCookie.state)) {
      res.status(400).json({ error: "Invalid or expired Vercel connection state. Please try again." });
      return;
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
      return fetch(VERCEL_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
    };

    let tokenRes = await exchangeCode(true);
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
      tokenRes = await fetch(VERCEL_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: ccBody.toString(),
      });
    }

    if (!tokenRes.ok) {
      const errBody = (await tokenRes.json().catch(() => null)) as {
        error?: string;
        error_description?: string;
      } | null;
      console.warn("Vercel token exchange failed:", {
        status: tokenRes.status,
        error: errBody?.error ?? "unknown",
        description: errBody?.error_description ?? "",
        redirectUri: getCallbackUri(config.appUrl),
        clientId: config.clientId,
        hasConfigId: Boolean(req.query.configurationId),
        source: req.query.source ?? null,
      });
      const detail = errBody?.error_description || errBody?.error;
      if (req.headers.accept?.includes("text/html")) {
        res.redirect(`${config.appUrl}/?vercel_error=failed`);
        return;
      }
      res.status(401).json({
        error: detail
          ? `Could not finish connecting your Vercel account: ${detail}`
          : "Could not finish connecting your Vercel account.",
      });
      return;
    }

    const tokenData = (await tokenRes.json()) as AccessTokenResponse;
    if (!tokenData.access_token) {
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
    const sessionKey = installationId || tokenData.user_id || crypto.randomUUID();
    const expiresAt =
      typeof tokenData.expires_in === "number" ? Date.now() + tokenData.expires_in * 1000 : null;

    const accountName = await fetchAccountLabel(tokenData.access_token, teamId);

    await options.tokenStore.set(sessionKey, {
      accessToken: tokenData.access_token,
      installationId,
      teamId,
      expiresAt,
    });

    req.session.vercel = {
      sessionKey,
      accountName,
      isTeam: Boolean(teamId),
      teamId,
      installationId,
    };
    if (req.session.pendingVercelUserId) {
      req.session.vercelOwnerUserId = req.session.pendingVercelUserId;
      delete req.session.pendingVercelUserId;
    }
    await new Promise<void>((resolve, reject) => {
      req.session.save((err) => (err ? reject(err) : resolve()));
    });

    res.redirect(`${config.appUrl}/`);
  });

  router.get("/me", async (req, res) => {
    const config = getConfig();
    // Whether "Connect Vercel" can work at all on this server.
    const canConnect = Boolean(config.clientId && config.clientSecret && config.slug && config.cookieSecret);

    // If this Vercel session is bound to a OneClick Deploy user, never expose
    // or reuse it for a different user or an unauthenticated caller.
    let ownedByAnotherUser = false;
    if (req.session?.vercelOwnerUserId) {
      const token = extractBearerToken(req);
      const authUser = token ? await (options.verifyToken ?? verifySupabaseToken)(token) : null;
      if (!authUser || authUser.id !== req.session.vercelOwnerUserId) {
        ownedByAnotherUser = true;
      }
    }

    const vercel = ownedByAnotherUser ? undefined : req.session?.vercel;
    const pasted =
      !ownedByAnotherUser && config.allowPastedToken && req.sessionID
        ? await options.tokenStore.get(pastedTokenKey(req.sessionID))
        : undefined;

    if (!vercel && !pasted) {
      const serverToken = Boolean(serverVercelToken());
      res.json({
        connected: serverToken,
        ...(serverToken ? { accountName: "the server's Vercel account", serverToken } : {}),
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
    const vercel = req.session?.vercel;
    if (vercel) {
      const stored = await options.tokenStore.get(vercel.sessionKey);
      if (vercel.installationId && stored?.accessToken) {
        try {
          const url = new URL(
            `${VERCEL_CONFIG_DELETE_BASE}/${encodeURIComponent(vercel.installationId)}`,
          );
          if (vercel.teamId) url.searchParams.set("teamId", vercel.teamId);
          await fetch(url.toString(), {
            method: "DELETE",
            headers: { Authorization: `Bearer ${stored.accessToken}` },
          });
        } catch {
          // Best-effort uninstall; always clear local session and token.
        }
      }
      await options.tokenStore.delete(vercel.sessionKey);
    }

    if (req.sessionID) {
      await options.tokenStore.delete(pastedTokenKey(req.sessionID));
    }

    await new Promise<void>((resolve) => {
      if (!req.session) {
        resolve();
        return;
      }
      req.session.destroy(() => resolve());
    });
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });

  // Developer-only fallback when ALLOW_PASTED_TOKEN=true.
  router.post("/integrations/vercel/token", async (req, res) => {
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

    req.session.vercel = req.session.vercel ?? {
      sessionKey: pastedTokenKey(req.sessionID),
      accountName: "Personal token",
      isTeam: false,
      teamId: null,
      installationId: null,
    };
    await options.tokenStore.set(pastedTokenKey(req.sessionID), {
      accessToken: token,
      installationId: null,
      teamId: null,
      expiresAt: null,
    });
    await new Promise<void>((resolve, reject) => {
      req.session.save((err) => (err ? reject(err) : resolve()));
    });
    res.json({ ok: true });
  });

  return router;
}
