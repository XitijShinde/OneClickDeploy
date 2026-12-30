import path from "node:path";
import { LIMITS } from "../../config.js";
import type { Check, Finding, ReadinessContext } from "../types.js";

// The host runs a build command and then serves one folder. If there is no
// build script, or the folder it is told to serve is not the folder the build
// writes, the deploy either fails or serves an empty site.

function vercelOutput(context: ReadinessContext, appDir: string): string | null {
  const candidates = [appDir === "." ? "vercel.json" : `${appDir}/vercel.json`, "vercel.json"];
  for (const candidate of candidates) {
    const file = context.files.find((source) => source.path === candidate);
    if (!file) continue;
    try {
      const parsed = JSON.parse(file.lines.join("\n"));
      if (typeof parsed.outputDirectory === "string") return parsed.outputDirectory.replace(/^\.\//, "");
    } catch {
      return null; // Unreadable vercel.json is not this check's problem.
    }
  }
  return null;
}

export const buildScript: Check = {
  id: "build-script",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "frontend" && app.type !== "static-html"),
  run(context) {
    const findings: Finding[] = [];

    for (const app of context.evidence.apps) {
      if (app.role !== "frontend" || findings.length >= LIMITS.findingsPerCheck) continue;
      if (app.type === "static-html") continue; // Plain HTML needs no build.

      const where = app.dir === "." ? "package.json" : `${app.dir}/package.json`;
      const info = context.packages.find((candidate) => candidate.dir === app.dir);

      if (!info?.scripts.build) {
        findings.push({
          checkId: "build-script",
          severity: "blocker",
          title: `The ${app.framework} frontend in ${app.dir === "." ? "the project root" : `${app.dir}/`} has no build script`,
          file: context.scan.byPath.has(where) ? where : undefined,
          fix: `Add "build": "vite build" (or your framework's build command) to the scripts in ${where}.`,
          autoFixable: false,
          plainExplanation:
            "The host runs npm run build to turn your source files into the files a browser can load. With no build script there is nothing for it to run.",
        });
        continue;
      }

      const output = app.outputDirectory;
      if (output && (output.startsWith("..") || path.posix.isAbsolute(output))) {
        findings.push({
          checkId: "build-script",
          severity: "blocker",
          title: `The build writes outside the project, to ${output}`,
          file: where,
          evidence: `Output folder: ${output}`,
          fix: "Change the build output folder so it stays inside the app folder, for example dist.",
          autoFixable: false,
          plainExplanation: "The host only serves files from inside your project folder, so a build that writes elsewhere leaves nothing to serve.",
        });
        continue;
      }

      const declared = vercelOutput(context, app.dir);
      if (declared && output && declared !== output) {
        findings.push({
          checkId: "build-script",
          severity: "blocker",
          title: `vercel.json serves ${declared}, but the build writes ${output}`,
          file: context.files.find((file) => path.posix.basename(file.path) === "vercel.json")?.path,
          evidence: `outputDirectory: "${declared}"`,
          fix: `Set outputDirectory to "${output}" in vercel.json, or change the build to write to ${declared}.`,
          autoFixable: false,
          plainExplanation: "Vercel looks in the folder you name for the finished site. If the build puts the site somewhere else, visitors get a blank page.",
        });
      }
    }

    return findings;
  },
};
