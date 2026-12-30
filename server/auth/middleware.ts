import type { Request, RequestHandler } from "express";
import { isSupabaseAuthConfigured, verifySupabaseToken, type AuthUser } from "./supabase.js";

export type VerifyTokenFn = (token: string) => Promise<AuthUser | null>;

export type AuthMiddlewareOptions = {
  verifyToken?: VerifyTokenFn;
  isConfigured?: () => boolean;
};

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
      authToken?: string;
    }
  }
}

declare module "express-session" {
  interface SessionData {
    // Projects uploaded from this browser session (before or after login).
    uploadedProjectIds?: string[];
    // Supabase user ID bound to the browser's current Vercel OAuth session, if any.
    vercelOwnerUserId?: string;
    // Temporary Supabase user ID captured right before redirecting to Vercel OAuth.
    pendingVercelUserId?: string;
    // Validated internal path to return to after Vercel OAuth completes.
    pendingVercelReturnTo?: string;
  }
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 && token.length <= 4096 ? token : null;
}

/**
 * Protects Express endpoints with verified Supabase JWT authentication.
 * Returns 503 if Supabase is not configured, 401 if the token is missing or invalid.
 */
export function createRequireAuth(options: AuthMiddlewareOptions = {}): RequestHandler {
  const isConfigured = options.isConfigured ?? (options.verifyToken ? () => true : isSupabaseAuthConfigured);
  const verifyToken = options.verifyToken ?? verifySupabaseToken;

  return async (req, res, next) => {
    if (!isConfigured()) {
      res.status(503).json({
        error: "User authentication is not configured on the server yet.",
      });
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: "Sign in to continue." });
      return;
    }

    const user = await verifyToken(token);
    if (!user) {
      res.status(401).json({ error: "Your session is invalid or has expired. Please sign in again." });
      return;
    }

    req.authUser = user;
    req.authToken = token;
    next();
  };
}

function normalizeOrigin(raw: string): string | null {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

export function allowedCorsOrigins(): Set<string> {
  const origins = new Set<string>();
  const configured = [process.env.FRONTEND_URL, process.env.APP_URL]
    .filter(Boolean)
    .flatMap((value) => String(value).split(","));

  for (const raw of configured) {
    const origin = normalizeOrigin(raw);
    if (origin) origins.add(origin);
  }

  if (process.env.NODE_ENV !== "production") {
    origins.add("http://localhost:5173");
    origins.add("http://127.0.0.1:5173");
  }

  return origins;
}

/**
 * Strict exact-origin CORS middleware with credentials support.
 * Never reflects arbitrary origins and never pairs wildcard "*" with credentials.
 */
export function createCorsMiddleware(allowed: Set<string> = allowedCorsOrigins()): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowed.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  };
}
