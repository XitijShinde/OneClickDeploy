import { LIMITS } from "../../analyzer/config.js";
import { request, settings, type RenderOptions } from "../render.js";
import type { RawLine } from "./clean.js";

// Render keeps a service's logs behind GET /v1/logs. We ask for the build and
// app logs of one service, oldest first, starting from a time we remember, and
// ask again every few seconds. Render also offers a websocket, but polling is
// simpler, works through any proxy, and is easy to test with recorded replies.

export type RenderLogPage = { lines: RawLine[]; nextStartTime: string | null; hasMore: boolean };

function labelOf(row: any, name: string): string | undefined {
  const labels: any[] = Array.isArray(row?.labels) ? row.labels : [];
  const found = labels.find((label) => label?.name === name);
  return typeof found?.value === "string" ? found.value : undefined;
}

function levelFromLabel(value: string | undefined): RawLine["level"] {
  if (!value) return undefined;
  if (/error|fatal|crit/i.test(value)) return "error";
  if (/warn/i.test(value)) return "warn";
  return undefined; // "info" from Render says little, so the text decides.
}

export function toRawLines(rows: any[]): RawLine[] {
  return rows.map((row) => ({
    id: typeof row?.id === "string" ? row.id : undefined,
    ts: String(row?.timestamp ?? ""),
    text: String(row?.message ?? ""),
    level: levelFromLabel(labelOf(row, "level")),
  }));
}

/** One page of logs for a service, oldest first, from `startTime` onwards. */
export async function fetchRenderLogPage(serviceId: string, startTime: string, options: RenderOptions = {}): Promise<RenderLogPage> {
  const s = settings(options);
  const query = new URLSearchParams({ ownerId: s.ownerId, startTime, direction: "forward", limit: "100" });
  query.append("resource", serviceId);
  query.append("type", "build");
  query.append("type", "app");

  const result = await request(s, `/logs?${query.toString()}`);
  if (!result.ok) return { lines: [], nextStartTime: null, hasMore: false };

  const rows: any[] = Array.isArray(result.body?.logs) ? result.body.logs : [];
  return {
    lines: toRawLines(rows),
    nextStartTime: typeof result.body?.nextStartTime === "string" ? result.body.nextStartTime : null,
    hasMore: result.body?.hasMore === true,
  };
}

/** Everything new since `startTime`, following Render's pages. Returns the next start time. */
export async function fetchRenderLogsSince(
  serviceId: string,
  startTime: string,
  options: RenderOptions = {},
): Promise<{ lines: RawLine[]; nextStartTime: string }> {
  const lines: RawLine[] = [];
  let cursor = startTime;

  // A few pages at most per poll, so one noisy build can't stall the loop.
  for (let page = 0; page < 5; page += 1) {
    const result = await fetchRenderLogPage(serviceId, cursor, options);
    lines.push(...result.lines);
    if (result.hasMore && result.nextStartTime) {
      cursor = result.nextStartTime;
      continue;
    }
    // On the last page, resume from the newest line we saw, not from "now":
    // Render can deliver lines a little late. Repeats are dropped by id.
    const newest = result.lines.at(-1)?.ts;
    if (newest) cursor = newest;
    break;
  }
  return { lines, nextStartTime: cursor };
}

export type LogFollower = { stop(): Promise<void> };

/**
 * Polls a service's logs until stopped. Stopping does one last fetch, because
 * the final lines (usually the error) often arrive a moment after the status.
 */
export function followRenderLogs(
  serviceId: string,
  since: Date,
  onLines: (lines: RawLine[]) => void,
  options: RenderOptions & { intervalMs?: number } = {},
): LogFollower {
  let cursor = since.toISOString();
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const intervalMs = options.intervalMs ?? LIMITS.logPollMs;

  const pollOnce = async () => {
    try {
      const result = await fetchRenderLogsSince(serviceId, cursor, options);
      cursor = result.nextStartTime;
      if (result.lines.length > 0) onLines(result.lines);
    } catch {
      // A missed poll is fine: the next one picks the lines up.
    }
  };

  const timer = setInterval(() => {
    running = running.then(pollOnce);
  }, intervalMs);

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
