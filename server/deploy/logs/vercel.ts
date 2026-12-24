import { LIMITS } from "../../analyzer/config.js";
import type { FetchLike } from "../github.js";
import type { RawLine } from "./clean.js";
import type { LogFollower } from "./render.js";

// Vercel keeps a deployment's build output behind
// GET /v3/deployments/{id}/events. With follow=1 it streams, but the framing of
// that stream isn't documented, so we use the plain JSON form and ask again
// every few seconds, passing `since` so each reply only has new events.

const API_BASE = "https://api.vercel.com";

export type VercelOptions = { token?: string; teamId?: string; fetchImpl?: FetchLike; intervalMs?: number };

// Event types that carry log text. The rest are bookkeeping.
const TEXT_TYPES = new Set(["stdout", "stderr", "command", "fatal", "exit"]);

function levelOf(event: any): RawLine["level"] {
  const type = String(event?.type ?? "");
  const level = String(event?.payload?.level ?? event?.level ?? "");
  if (type === "stderr" || type === "fatal" || level === "error") return "error";
  if (level === "warning") return "warn";
  return undefined;
}

export function toRawLines(events: any[]): RawLine[] {
  return events
    .filter((event) => TEXT_TYPES.has(String(event?.type ?? "")))
    .map((event) => {
      const payload = event?.payload ?? event;
      const time = Number(payload?.date ?? event?.created ?? 0);
      return {
        id: payload?.id ? `${payload.id}:${payload.serial ?? ""}` : undefined,
        ts: time ? new Date(time).toISOString() : "",
        text: String(payload?.text ?? event?.text ?? ""),
        level: levelOf(event),
      };
    });
}

/** All events after `since` (milliseconds), oldest first. Also returns the newest time seen. */
export async function fetchVercelEvents(
  deploymentId: string,
  since: number,
  options: VercelOptions = {},
): Promise<{ lines: RawLine[]; newest: number }> {
  const token = options.token ?? process.env.VERCEL_TOKEN ?? "";
  if (!token) throw new Error("VERCEL_TOKEN isn't set, so we can't read the Vercel build logs. Add it to .env.");
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));

  const query = new URLSearchParams({ builds: "1", direction: "forward", limit: "-1", since: String(since) });
  const teamId = options.teamId ?? process.env.VERCEL_TEAM_ID;
  if (teamId) query.set("teamId", teamId);

  let response: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    response = await fetchImpl(`${API_BASE}/v3/deployments/${encodeURIComponent(deploymentId)}/events?${query}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: controller.signal,
    });
  } catch {
    return { lines: [], newest: since };
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) return { lines: [], newest: since };

  const body = await response.json().catch(() => []);
  const events: any[] = Array.isArray(body) ? body : [];
  const newest = events.reduce((latest, event) => Math.max(latest, Number(event?.payload?.date ?? event?.created ?? 0)), since);
  return { lines: toRawLines(events), newest };
}

/** Polls a deployment's events until stopped, with one last fetch on stop. */
export function followVercelEvents(
  deploymentId: string,
  since: Date,
  onLines: (lines: RawLine[]) => void,
  options: VercelOptions = {},
): LogFollower {
  let cursor = since.getTime();
  let stopped = false;
  let running: Promise<void> = Promise.resolve();

  const pollOnce = async () => {
    try {
      const result = await fetchVercelEvents(deploymentId, cursor, options);
      cursor = result.newest;
      if (result.lines.length > 0) onLines(result.lines);
    } catch {
      // Picked up on the next poll.
    }
  };

  const timer = setInterval(() => {
    running = running.then(pollOnce);
  }, options.intervalMs ?? LIMITS.logPollMs);

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await running;
      await pollOnce();
    },
  };
}
