import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

export type AuthUser = {
  id: string;
  email: string | null;
  name: string;
  avatarUrl: string | null;
  providers: string[];
};

let cachedClient: SupabaseClient | null = null;
let cachedConfigKey = "";

export function isSupabaseAuthConfigured(): boolean {
  const url = process.env.SUPABASE_URL?.trim();
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
  return Boolean(url && anonKey);
}

function getClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) return null;

  const key = `${url}|${anonKey}`;
  if (!cachedClient || cachedConfigKey !== key) {
    cachedClient = createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedConfigKey = key;
  }
  return cachedClient;
}

function toAuthUser(user: User): AuthUser {
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const fullName =
    (typeof meta.full_name === "string" && meta.full_name.trim()) ||
    (typeof meta.name === "string" && meta.name.trim()) ||
    (user.email ? user.email.split("@")[0] : "Developer");
  const avatarUrl =
    (typeof meta.avatar_url === "string" && meta.avatar_url.trim()) ||
    (typeof meta.picture === "string" && meta.picture.trim()) ||
    null;
  const providers = Array.isArray(user.app_metadata?.providers)
    ? user.app_metadata.providers.filter((item): item is string => typeof item === "string")
    : typeof user.app_metadata?.provider === "string"
      ? [user.app_metadata.provider]
      : [];

  return {
    id: user.id,
    email: user.email ?? null,
    name: fullName,
    avatarUrl,
    providers,
  };
}

export const REAUTH_MAX_AGE_SEC = 5 * 60;
const ALLOWED_REAUTH_METHODS = new Set(["oauth", "otp", "email/otp"]);

export type ReauthVerification = {
  recent: boolean;
  method: string | null;
  authenticatedAt: string | null;
  expiresInSec: number;
  reason?: "missing_token" | "malformed_token" | "subject_mismatch" | "missing_amr" | "invalid_timestamp" | "future_timestamp" | "expired";
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return decoded && typeof decoded === "object" && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Checks whether a token that has ALREADY been verified live via Supabase
 * `auth.getUser(token)` proves interactive reauthentication within the last
 * 5 minutes.
 *
 * Strictly inspects JWT `amr` method timestamps (never `iat`, because token
 * refresh updates `iat` without reauthenticating the user) and fails closed
 * on missing, malformed, mismatched-subject, future, or expired timestamps.
 */
export function verifyRecentReauth(
  verifiedToken: string,
  expectedUserId: string,
  nowSec = Math.floor(Date.now() / 1000),
): ReauthVerification {
  if (!verifiedToken) {
    return { recent: false, method: null, authenticatedAt: null, expiresInSec: 0, reason: "missing_token" };
  }
  const payload = decodeJwtPayload(verifiedToken);
  if (!payload) {
    return { recent: false, method: null, authenticatedAt: null, expiresInSec: 0, reason: "malformed_token" };
  }
  if (payload.sub !== expectedUserId) {
    return { recent: false, method: null, authenticatedAt: null, expiresInSec: 0, reason: "subject_mismatch" };
  }
  if (!Array.isArray(payload.amr) || payload.amr.length === 0) {
    return { recent: false, method: null, authenticatedAt: null, expiresInSec: 0, reason: "missing_amr" };
  }

  let bestMethod: string | null = null;
  let bestTs = -1;
  let sawFuture = false;
  let sawInvalid = false;

  for (const entry of payload.amr) {
    if (!entry || typeof entry !== "object") {
      sawInvalid = true;
      continue;
    }
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    if (typeof method !== "string" || !ALLOWED_REAUTH_METHODS.has(method.toLowerCase())) {
      continue;
    }
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
      sawInvalid = true;
      continue;
    }
    if (timestamp > nowSec) {
      sawFuture = true;
      continue;
    }
    if (timestamp > bestTs) {
      bestTs = timestamp;
      bestMethod = method.toLowerCase();
    }
  }

  if (bestTs < 0) {
    return {
      recent: false,
      method: null,
      authenticatedAt: null,
      expiresInSec: 0,
      reason: sawFuture ? "future_timestamp" : sawInvalid ? "invalid_timestamp" : "missing_amr",
    };
  }

  const ageSec = nowSec - bestTs;
  if (ageSec > REAUTH_MAX_AGE_SEC) {
    return {
      recent: false,
      method: bestMethod,
      authenticatedAt: new Date(bestTs * 1000).toISOString(),
      expiresInSec: 0,
      reason: "expired",
    };
  }

  return {
    recent: true,
    method: bestMethod,
    authenticatedAt: new Date(bestTs * 1000).toISOString(),
    expiresInSec: Math.max(0, REAUTH_MAX_AGE_SEC - ageSec),
  };
}

/**
 * Verifies a Supabase access token server-side with Supabase Auth.
 * Never logs the token or raw error details.
 */
export async function verifySupabaseToken(token: string): Promise<AuthUser | null> {
  const client = getClient();
  if (!client || !token) return null;

  try {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user) return null;
    return toAuthUser(data.user);
  } catch {
    return null;
  }
}
