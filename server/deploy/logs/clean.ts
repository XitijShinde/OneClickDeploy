import type { LogLine } from "../../../shared/plan.js";
import { redactSecrets } from "../../analyzer/redact.js";

// Every log line passes through here before it is stored, sent to the browser
// or shown to the AI. Platforms colour their logs, repeat lines when we poll,
// and may print values we set, so all three are dealt with in one place.

// eslint-disable-next-line no-control-regex
// Colour codes (ESC [ ... m), window titles (ESC ] ... BEL) and character-set
// switches (ESC ( B), which Render's own "==>" lines contain.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)|\u001b[()*+][0-9A-Za-z]|\u001b[=>78c]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Builds a redactor that removes our secret patterns plus the exact values of
 * the environment variables we set for this deploy. Very short values are
 * skipped, because hiding "1" or "on" would blank out ordinary log text.
 */
export function makeRedactor(envValues: string[] = []): (text: string) => string {
  const values = [...new Set(envValues.filter((value) => value.length >= 6))].sort((a, b) => b.length - a.length);
  return (text) => {
    let result = redactSecrets(text);
    for (const value of values) result = result.split(value).join("[REDACTED]");
    return result;
  };
}

export function levelOf(text: string): LogLine["level"] {
  // "Error" also ends names like ModuleNotFoundError, so no word boundary before it.
  if (/(error|exception)\b|\bERR!|\b(traceback|failed|fatal|cannot|could not|not found|killed)\b/i.test(text)) return "error";
  if (/\b(warn|warning|deprecated)\b/i.test(text)) return "warn";
  return "info";
}

export type RawLine = { id?: string; ts: string; text: string; level?: LogLine["level"] };

/**
 * Turns raw platform lines into stored lines: strips colour, redacts, trims,
 * and drops anything already seen. The `seen` set lives as long as one deploy.
 */
export function cleanLines(
  raw: RawLine[],
  base: Pick<LogLine, "service" | "platform">,
  redact: (text: string) => string,
  seen: Set<string>,
): LogLine[] {
  const lines: LogLine[] = [];
  for (const row of raw) {
    const text = redact(stripAnsi(row.text)).replace(/\s+$/, "").slice(0, 500);
    if (!text.trim()) continue;

    const key = row.id ?? `${row.ts}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);

    lines.push({ ...base, ts: row.ts, text, level: row.level ?? levelOf(text) });
  }
  return lines;
}
