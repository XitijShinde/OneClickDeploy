import type { Request } from "express";
import {
  getValidIntegrationAuth,
  pastedTokenKey,
  type IntegrationConfig,
} from "./integration.js";
import type { TokenStore } from "./tokenStore.js";

// Whose Vercel account a deploy goes to. A visitor's own connection wins; the
// server's token is only used when ALLOW_DEV_VERCEL_TOKEN switches it on.

export type VercelAuth = {
  token: string;
  teamId?: string;
  // True when it is our own token, so cleanup is allowed to delete the project.
  ownedByServer: boolean;
};

export type VercelAuthResult = { auth: VercelAuth | null; error?: string };

export function serverVercelToken(): string | null {
  if (process.env.ALLOW_DEV_VERCEL_TOKEN !== "true") return null;
  return process.env.VERCEL_TOKEN?.trim() || null;
}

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
