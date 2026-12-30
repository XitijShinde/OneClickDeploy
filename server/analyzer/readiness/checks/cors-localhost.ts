import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// CORS is the backend's list of websites allowed to call it. If that list only
// contains localhost, the deployed frontend is refused by the deployed backend
// and every request fails in the browser.

const CORS_LINE = /cors|access-control-allow-origin|allow_origins|allowed_origins/i;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i;
const READS_ENV = /process\.env|import\.meta\.env|os\.getenv|os\.environ/;

export const corsLocalhost: Check = {
  id: "cors-localhost",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "backend"),
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (file.role !== "backend") continue;

      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck) return;
        if (isCommentLine(line) || READS_ENV.test(line)) return;
        if (!CORS_LINE.test(line) || !LOCAL_URL.test(line)) return;

        findings.push({
          checkId: "cors-localhost",
          severity: "blocker",
          title: "The allowed CORS origin is hardcoded to localhost",
          file: file.path,
          line: index + 1,
          evidence: line.trim().slice(0, 200),
          fix: "Read the allowed origin from FRONTEND_URL, and set that variable to the deployed site's address.",
          autoFixable: false,
          plainExplanation:
            "The backend only accepts browser requests from the addresses it lists. Your deployed site has a different address, so the browser blocks every call and the page looks broken even though both parts are running.",
        });
      });
    }

    return findings;
  },
};
