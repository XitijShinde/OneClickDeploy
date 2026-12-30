import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// Render decides which port your server must listen on and passes it as PORT.
// A server that listens on 5000 instead is running, but nothing can reach it,
// so the deploy fails its health check.

const JS_LISTEN = /\.listen\s*\(\s*['"]?(\d{2,5})\b/;
const PY_RUN = /\.run\s*\([^)]*\bport\s*=\s*['"]?(\d{2,5})\b/;
const READS_ENV = /process\.env|import\.meta\.env|os\.getenv|os\.environ|\$PORT/;

export const hardcodedPort: Check = {
  id: "hardcoded-port",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "backend"),
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (file.role !== "backend") continue;
      const python = file.path.endsWith(".py");

      // A Python app.run(...) block only runs locally when the real start
      // command is gunicorn or uvicorn, so it can't break the deploy.
      const startedByServer = context.evidence.apps.some(
        (app) => app.dir === file.appDir && /^(gunicorn|uvicorn)\b/.test(app.startCommand ?? ""),
      );
      const severity = python && startedByServer ? "warning" : "blocker";

      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck) return;
        if (isCommentLine(line) || READS_ENV.test(line)) return;

        const match = line.match(python ? PY_RUN : JS_LISTEN);
        if (!match) return;

        findings.push({
          checkId: "hardcoded-port",
          severity,
          title: `The server listens on port ${match[1]} instead of the one Render gives it`,
          file: file.path,
          line: index + 1,
          evidence: line.trim().slice(0, 200),
          fix: python
            ? 'Use port=int(os.getenv("PORT", 5000)) so the hosted port is used when there is one.'
            : "Use process.env.PORT || 5000 so the hosted port is used when there is one.",
          autoFixable: false,
          plainExplanation:
            severity === "warning"
              ? "This only runs when you start the file yourself, so the deploy still works. It is worth reading PORT here anyway, so local and hosted behave the same."
              : "The host picks the port and tells your app through the PORT variable. If the app ignores it and listens somewhere else, the host finds nothing listening and marks the deploy as failed.",
        });
      });
    }

    return findings;
  },
};
