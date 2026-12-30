import { LIMITS } from "../../config.js";
import { ENV_TEMPLATE } from "../../evidence.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding, SourceFile } from "../types.js";

// A localhost URL works on your machine and nowhere else. Once the site is
// hosted, the browser asks its own machine for the API and gets nothing.
//
// Three cases, from worst to harmless:
// - hardcoded in source code, with no env variable around it: a blocker
// - a default after an env variable (VITE_API_URL || "http://localhost:3000"):
//   a warning, because setting the variable on the host fixes it
// - only in an example env file (.env.example): info, a reminder to set it

const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?/i;

// Only code that ships. Docs, package.json and env templates are not code.
const SOURCE_FILE = /\.(js|jsx|ts|tsx|mjs|cjs|vue|svelte|py|html)$/;

// Build config may legitimately proxy to localhost during development.
const CONFIG_FILE = /(^|\/)[\w.-]*\.config\.[cm]?[jt]s$/;

// Tests and docs never run in production.
const NOT_SHIPPED = /(^|\/)(tests?|__tests__|__mocks__|spec|e2e|cypress|docs?)\/|\.(test|spec)\.[\w]+$/;

const EXAMPLE_ENV = ENV_TEMPLATE;

// `import.meta.env.X || "http://localhost..."`, also with ?? and process.env.
const JS_FALLBACK =
  /(?:import\.meta\.env|process\.env)(?:\.([A-Za-z_]\w*)|\[\s*['"]([A-Za-z_]\w*)['"]\s*\])\s*(?:\|\||\?\?)\s*['"`]https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/;

// `os.environ.get("X", "http://localhost...")` and `os.getenv("X", "...")`.
const PY_FALLBACK = /os\.(?:environ\.get|getenv)\(\s*['"]([A-Za-z_]\w*)['"]\s*,\s*['"]https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/;

const EXPLANATION =
  "localhost means \"this computer\". In a visitor's browser that is their own computer, not your server, so this request fails after deployment.";

// The env variable this line falls back from, or null when the URL is hardcoded.
export function fallbackVariable(line: string): string | null {
  const js = line.match(JS_FALLBACK);
  if (js) return js[1] ?? js[2];
  return line.match(PY_FALLBACK)?.[1] ?? null;
}

const isSourceCode = (file: SourceFile) => SOURCE_FILE.test(file.path) && !CONFIG_FILE.test(file.path) && !NOT_SHIPPED.test(file.path);

function sourceFinding(file: SourceFile, line: string, index: number, url: string): Finding {
  const variable = fallbackVariable(line);
  const base = { checkId: "hardcoded-localhost", file: file.path, line: index + 1, evidence: line.trim().slice(0, 200), autoFixable: false };

  if (variable) {
    return {
      ...base,
      severity: "warning",
      title: `${variable} falls back to ${url}`,
      fix: `Set ${variable} on the host to your deployed backend URL.`,
      plainExplanation: `The code reads ${variable} first, which is right. If ${variable} isn't set on the host, it uses localhost, which fails for visitors.`,
    };
  }

  return {
    ...base,
    severity: "blocker",
    title: `Frontend code calls ${url}`,
    fix: "Move the URL into an environment variable such as VITE_API_URL and set it to the deployed backend URL.",
    plainExplanation: EXPLANATION,
  };
}

function exampleFinding(file: SourceFile, line: string, index: number): Finding {
  const variable = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/)?.[1] ?? "the backend URL variable";
  return {
    checkId: "hardcoded-localhost",
    severity: "info",
    title: `Set ${variable} to your deployed backend link when deploying`,
    file: file.path,
    line: index + 1,
    evidence: line.trim().slice(0, 200),
    fix: `When you deploy, set ${variable} to your deployed backend URL. The localhost value is only for your own computer.`,
    autoFixable: false,
    plainExplanation: "This is an example settings file, so localhost here is fine. It's a reminder of what to set on the host.",
  };
}

export const hardcodedLocalhost: Check = {
  id: "hardcoded-localhost",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "frontend"),
  run(context) {
    const findings: Finding[] = [];
    const frontendFiles = context.files.filter((file) => file.role === "frontend");

    for (const file of frontendFiles.filter(isSourceCode)) {
      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck || isCommentLine(line)) return;
        const match = line.match(LOCAL_URL);
        if (match) findings.push(sourceFinding(file, line, index, match[0]));
      });
    }

    // Only a reminder, and only when the code itself has nothing to report.
    if (findings.length > 0) return findings;
    for (const file of frontendFiles.filter((candidate) => EXAMPLE_ENV.test(candidate.path))) {
      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck || isCommentLine(line) || !LOCAL_URL.test(line)) return;
        findings.push(exampleFinding(file, line, index));
      });
    }

    return findings;
  },
};
