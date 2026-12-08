import type { Request, RequestHandler } from "express";

export type RateLimitOptions = {
  windowMs?: number;
  maxRequests?: number;
  keyFn?: (req: Request) => string;
};

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_REQUESTS = 10;

/**
 * Simple sliding-window rate limiter for deployment endpoints.
 */
export function createDeployRateLimiter(options: RateLimitOptions = {}): RequestHandler {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const maxRequests = options.maxRequests ?? DEFAULT_MAX_REQUESTS;
  const keyFn = options.keyFn ?? ((req) => req.session?.vercel?.sessionKey ?? req.ip ?? "anonymous");
  const hits = new Map<string, number[]>();

  return (req, res, next) => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const key = keyFn(req);

    const recent = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        error: "Too many deployment requests. Please wait a few minutes and try again.",
      });
      return;
    }

    recent.push(now);
    hits.set(key, recent);
    next();
  };
}
