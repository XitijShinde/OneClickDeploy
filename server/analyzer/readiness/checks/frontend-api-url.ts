import type { Check, Finding } from "../types.js";

// To deploy a frontend and a backend together we have to tell the frontend
// where its backend ended up. That is only possible if the code reads the
// address from an environment variable, because the address isn't known until
// the backend has been deployed.

// A frontend that never calls an API needs no address for one.
const CALLS_AN_API = /\bfetch\s*\(|\baxios\b|XMLHttpRequest|\$\.ajax|useQuery\s*\(/;

export const frontendApiUrl: Check = {
  id: "frontend-api-url",
  run(context) {
    // A frontend with no backend in the project has nothing to point at.
    if (!context.evidence.apps.some((app) => app.role === "backend")) return [];

    const findings: Finding[] = [];

    for (const app of context.evidence.apps) {
      if (app.role !== "frontend" || app.apiUrlEnvVar) continue;

      const callsApi = context.files.some(
        (file) => file.role === "frontend" && file.appDir === app.dir && file.lines.some((line) => CALLS_AN_API.test(line)),
      );
      if (!callsApi) continue;

      const example =
        app.type === "nextjs" ? "NEXT_PUBLIC_API_URL" : app.type === "react-cra" ? "REACT_APP_API_URL" : "VITE_API_URL";

      findings.push({
        checkId: "frontend-api-url",
        severity: "blocker",
        title: "The frontend has no environment variable for the backend address",
        file: app.dir === "." ? undefined : app.dir,
        fix: `Read the backend address from ${example} and use it wherever the code calls the API.`,
        autoFixable: false,
        plainExplanation: `The backend's address only exists once it has been deployed, so it can't be written into the code. We set ${example} for you at build time, but only if the code reads it.`,
      });
    }

    return findings;
  },
};
