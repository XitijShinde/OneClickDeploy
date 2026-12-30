import path from "node:path";
import type { Check, Finding } from "../types.js";

// A single-page app has one real file, index.html, and React Router changes the
// address bar without asking the server. Open /about directly, or press
// refresh there, and the host looks for a file called /about and returns 404.

const ROUTERS = ["react-router-dom", "react-router", "@tanstack/react-router"];

export const spaRefresh404: Check = {
  id: "spa-refresh-404",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "frontend" && !app.servedBy && app.type !== "nextjs" && app.type !== "static-html"),
  run(context) {
    const findings: Finding[] = [];

    for (const app of context.evidence.apps) {
      if (app.role !== "frontend" || app.type === "nextjs" || app.servedBy) continue; // Next.js and our own server route by themselves.

      const info = context.packages.find((candidate) => candidate.dir === app.dir);
      const router = ROUTERS.find((name) => info?.dependencies.has(name));
      if (!router) continue;

      const hasRewrite = context.files.some(
        (file) =>
          path.posix.basename(file.path) === "vercel.json" &&
          /"(rewrites|routes)"/.test(file.lines.join("\n")),
      );
      if (hasRewrite) continue;

      findings.push({
        checkId: "spa-refresh-404",
        severity: "warning",
        title: "Refreshing any page except the home page will show a 404",
        file: app.dir === "." ? "package.json" : `${app.dir}/package.json`,
        evidence: `${router} is used, but no vercel.json rewrite sends unknown paths to index.html.`,
        fix: 'Add a vercel.json containing {"rewrites":[{"source":"/(.*)","destination":"/index.html"}]}.',
        autoFixable: true,
        plainExplanation:
          "Your app has only one real page, index.html, and React Router draws the rest. The host doesn't know that, so it needs one rule: send every address to index.html and let React decide what to show.",
      });
    }

    return findings;
  },
};
