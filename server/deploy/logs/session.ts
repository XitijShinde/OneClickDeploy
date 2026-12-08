import type { FriendlyStage, FriendlyStageName, LogLine } from "../../../shared/plan.js";
import { cleanLines, makeRedactor, type RawLine } from "./clean.js";
import { createStageTracker, stageFor } from "./stages.js";

// Everything that happens to the log of one service during one deploy:
// clean each new line, remember it, and announce a friendly stage when the
// log shows the deploy has moved on.

export type LogSessionOptions = {
  service: LogLine["service"];
  platform: LogLine["platform"];
  envValues?: string[]; // Values we set for this deploy, hidden from every line.
  onLogs?: (lines: LogLine[]) => void;
  onStage?: (stage: FriendlyStage) => void;
};

export function createLogSession(options: LogSessionOptions) {
  const redact = makeRedactor(options.envValues);
  const seen = new Set<string>();
  const tracker = createStageTracker();
  const kept: LogLine[] = [];

  const announce = (update: { stage: FriendlyStageName; message: string } | null) => {
    const next = tracker.next(update);
    if (next) options.onStage?.({ service: options.service, ...next });
  };

  return {
    /** Takes raw lines from a platform; returns only the new, cleaned ones. */
    add(raw: RawLine[]): LogLine[] {
      const lines = cleanLines(raw, { service: options.service, platform: options.platform }, redact, seen);
      if (lines.length === 0) return lines;
      kept.push(...lines);
      options.onLogs?.(lines);
      for (const line of lines) announce(stageFor(line.text));
      return lines;
    },

    /** Moves to a stage we know about without a log line, like pushing the code. */
    stage(stage: FriendlyStageName, message: string) {
      announce({ stage, message });
    },

    texts: () => kept.map((line) => line.text),
    redact,
  };
}
