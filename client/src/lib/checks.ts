import type { Readiness } from "../../../shared/plan";

// The server's readiness checks (server/analyzer/readiness/checks/index.ts),
// named for a beginner. A check with no finding passed. Keep this list in step
// with the server: a new server check only shows here once it is added.
export const CHECK_NAMES: Record<string, string> = {
  "hardcoded-localhost": "No hardcoded localhost links",
  "hardcoded-port": "Server listens on $PORT",
  "missing-dependency": "Every npm import is in package.json",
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
  "python-requirements": "requirements.txt is there",
  "python-imports": "Every import is in requirements.txt",
  "python-app": "Found the app to start",
  "python-model-files": "Model files are in the zip",
  "python-model-version": "The saved model will open",
  "env-file": "Starts without a private settings file",
  "deploy-target": "We know where to deploy it",
};

export type CheckSummary = { passed: string[]; total: number };

/** The checks that passed, out of those that apply. A check with nothing to
 *  look at, such as package.json on a Python project, is in neither number. */
export function checkSummary(readiness: Readiness | undefined): CheckSummary {
  if (readiness?.checks) {
    const ran = readiness.checks.filter((check) => check.status !== "not_applicable" && check.id in CHECK_NAMES);
    return { passed: ran.filter((check) => check.status === "pass").map((check) => check.id), total: ran.length };
  }
  // A plan saved before checks had a status: only what failed is known.
  const failing = new Set((readiness?.findings ?? []).filter((finding) => finding.severity !== "info").map((finding) => finding.checkId));
  const original = Object.keys(CHECK_NAMES).slice(0, 19);
  return { passed: original.filter((id) => !failing.has(id)), total: original.length };
}
