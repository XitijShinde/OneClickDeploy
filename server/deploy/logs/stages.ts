import { FRIENDLY_STAGES, type FriendlyStageName } from "../../../shared/plan.js";

// Turns log lines into the five steps a beginner sees. Rules only: this runs on
// every line, so it has to be instant and free. Each rule is a pattern and a
// short message with no jargon.

type StageRule = {
  stage: FriendlyStageName;
  pattern: RegExp;
  message: (match: RegExpMatchArray) => string;
};

const fixed = (text: string) => () => text;

// Counts the names after "Successfully installed", which pip prints at the end.
function pipCount(match: RegExpMatchArray): string {
  const count = match[1].trim().split(/\s+/).length;
  return `Installed ${count} package${count === 1 ? "" : "s"} your project needs`;
}

export const STAGE_RULES: StageRule[] = [
  // Getting the code.
  { stage: "code", pattern: /\b(Cloning|Checking out commit|Fetching|Downloading cache|Retrieving list of deployment files)\b/i, message: fixed("Getting your code ready") },

  // Installing packages. The ones that give a count come first.
  { stage: "install", pattern: /\badded (\d+) packages?\b/i, message: (m) => `Installed ${m[1]} package${m[1] === "1" ? "" : "s"} your project needs` },
  { stage: "install", pattern: /Successfully installed (.+)$/i, message: pipCount },
  { stage: "install", pattern: /\b(npm (install|ci)|pip install|yarn install|pnpm install|Collecting \S+|Installing dependencies|Installing collected packages|Running "install" command)\b/i, message: fixed("Installing the packages your project needs") },

  // Building.
  { stage: "build", pattern: /\b(vite build|next build|react-scripts build|Running build(?! in )|Running "(npm run )?build"|npm run build|Creating an optimized production build|building for production)/i, message: fixed("Building your website") },
  { stage: "build", pattern: /==> Uploading build|Build successful|Compiled successfully|built in \d/i, message: fixed("Your project built without errors") },

  // Starting the server.
  { stage: "start", pattern: /\b(Running ['"]?(gunicorn|uvicorn|node|npm start|python)|Starting gunicorn|Booting worker|Uvicorn running on|Listening (on|at)|listening on port|Server running on|Starting service)\b|==> Deploying/i, message: fixed("Starting your server") },

  // Live.
  { stage: "live", pattern: /Your service is live|==> Available at|Deployment completed|\bReady!? Deployed\b|status: READY/i, message: fixed("Your app is live") },
];

/** The friendly stage a single log line points to, or null if it says nothing new. */
export function stageFor(text: string): { stage: FriendlyStageName; message: string } | null {
  for (const rule of STAGE_RULES) {
    const match = text.match(rule.pattern);
    if (match) return { stage: rule.stage, message: rule.message(match) };
  }
  return null;
}

const rank = (stage: FriendlyStageName) => FRIENDLY_STAGES.indexOf(stage);

/**
 * Remembers where a service has got to, so stages only move forward and the
 * same message isn't sent twice. A better message for the current stage, such
 * as one with a package count, is still let through.
 */
export function createStageTracker() {
  let current: { stage: FriendlyStageName; message: string } | null = null;

  return {
    /** Returns the stage to announce, or null when nothing changed. */
    next(update: { stage: FriendlyStageName; message: string } | null) {
      if (!update) return null;
      if (current && rank(update.stage) < rank(current.stage)) return null;
      if (current && update.stage === current.stage && update.message === current.message) return null;
      // Within one stage, only a message with a number beats the plain one.
      if (current && update.stage === current.stage && !/\d/.test(update.message)) return null;
      current = update;
      return update;
    },
    current: () => current,
  };
}
