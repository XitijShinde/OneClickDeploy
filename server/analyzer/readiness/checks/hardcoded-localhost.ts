import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// A localhost URL works on your machine and nowhere else. Once the site is
// hosted, the browser asks its own machine for the API and gets nothing.

const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?/i;

// Build config may legitimately proxy to localhost during development.
const CONFIG_FILE = /(^|\/)[\w.-]*\.config\.[cm]?[jt]s$/;

export const hardcodedLocalhost: Check = {
  id: "hardcoded-localhost",
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (file.role !== "frontend" || CONFIG_FILE.test(file.path)) continue;

      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck || isCommentLine(line)) return;
        const match = line.match(LOCAL_URL);
        if (!match) return;

        findings.push({
          checkId: "hardcoded-localhost",
          severity: "blocker",
          title: `Frontend code calls ${match[0]}`,
          file: file.path,
          line: index + 1,
          evidence: line.trim().slice(0, 200),
          fix: "Move the URL into an environment variable such as VITE_API_URL and set it to the deployed backend URL.",
          autoFixable: false,
          plainExplanation:
            "localhost means \"this computer\". In a visitor's browser that is their own computer, not your server, so this request fails after deployment.",
        });
      });
    }

    return findings;
  },
};
