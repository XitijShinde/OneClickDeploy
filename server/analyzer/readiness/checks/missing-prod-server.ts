import path from "node:path";
import type { Check, Finding } from "../types.js";

// Flask's and FastAPI's built-in servers are for development only, so Render
// starts the app with gunicorn or uvicorn instead. If that server isn't in
// requirements.txt it was never installed, and the start command fails.

export const missingProdServer: Check = {
  id: "missing-prod-server",
  appliesTo: (context) => context.evidence.apps.some((app) => app.type === "python-backend"),
  run(context) {
    const findings: Finding[] = [];

    for (const app of context.evidence.apps) {
      if (app.role !== "backend" || app.type !== "python-backend") continue;

      // Which server the plan's own start command depends on.
      const needed = app.startCommand?.startsWith("uvicorn") ? "uvicorn" : app.startCommand?.startsWith("gunicorn") ? "gunicorn" : null;
      if (!needed) continue;

      const requirements = context.files.find(
        (file) => file.appDir === app.dir && /^requirements[\w.-]*\.txt$/.test(path.posix.basename(file.path)),
      );
      if (!requirements) continue; // No requirements file is a different problem.

      const installed = requirements.lines.some((line) => new RegExp(`^\\s*${needed}\\b`, "i").test(line));
      if (installed) continue;

      findings.push({
        checkId: "missing-prod-server",
        severity: "blocker",
        title: `${needed} is missing from ${path.posix.basename(requirements.path)}`,
        file: requirements.path,
        fix: `Add ${needed} to ${path.posix.basename(requirements.path)}.`,
        autoFixable: false,
        plainExplanation: `${app.framework}'s own server is only meant for your machine, so the deployed app is started with ${needed} instead. Because ${needed} isn't listed as a dependency it never gets installed, and the start command fails straight away.`,
      });
    }

    return findings;
  },
};
