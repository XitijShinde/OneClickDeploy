import type { Finding } from "../../../shared/plan";

// The server's 19 readiness checks (server/analyzer/readiness/checks/index.ts),
// named for a beginner. A check with no finding passed. Keep this list in step
// with the server: a new server check only shows here once it is added.
export const CHECK_NAMES: Record<string, string> = {
  "hardcoded-localhost": "No hardcoded localhost links",
  "hardcoded-port": "Server listens on $PORT",
  "missing-dependency": "Every import is in package.json",
  "cors-localhost": "CORS isn't pinned to localhost",
  "import-case": "Import names match file names",
  "build-script": "Build script and output folder found",
  "env-vars": "Env variable names will reach the browser",
  "spa-refresh-404": "Page refresh won't show 404",
  "machine-paths": "No paths from your own computer",
  "missing-prod-server": "A production server is listed",
  "local-storage": "Nothing saved to a disk that gets wiped",
  "large-files": "No files too large to deploy",
  "frontend-api-url": "The page can find the backend",
  "hardcoded-secret": "No API keys written in the code",
  "browser-ai-key": "AI keys stay off the website",
  "heavy-ml": "Fits the free plan's 512 MB",
  "vector-store-disk": "Search index isn't lost on restart",
  "gradio-port": "Gradio listens on the right port",
  "database-file": "No database data copied to the server",
};

export function passedChecks(findings: Finding[]): string[] {
  const failing = new Set(findings.filter((finding) => finding.severity !== "info").map((finding) => finding.checkId));
  return Object.keys(CHECK_NAMES).filter((id) => !failing.has(id));
}

export const TOTAL_CHECKS = Object.keys(CHECK_NAMES).length;
