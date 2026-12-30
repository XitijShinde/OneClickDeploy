import { LIMITS, isPlatformEnvVar } from "../../config.js";
import type { ProjectType } from "../../../../shared/plan.js";
import type { Check, EnvRef, Finding, ReadinessContext, SourceFile } from "../types.js";

// Frontend code is compiled before a browser sees it, so the build tool swaps
// in only the variables whose names carry its prefix. Everything else arrives
// as undefined, and the app breaks quietly.

const PREFIX_BY_TYPE: Partial<Record<ProjectType, string>> = {
  "react-vite": "VITE_",
  "vite-spa": "VITE_",
  "react-cra": "REACT_APP_",
  nextjs: "NEXT_PUBLIC_",
};


function frontendAppFor(context: ReadinessContext, file: SourceFile) {
  if (file.role !== "frontend") return null;
  return context.evidence.apps.find((app) => app.role === "frontend" && app.dir === file.appDir) ?? null;
}

// Next.js server code may read any variable. Only client components are limited.
function isClientFile(file: SourceFile): boolean {
  return file.lines.slice(0, 5).some((line) => /^['"]use client['"]/.test(line.trim()));
}

function prefixProblem(reference: EnvRef, prefix: string, framework: string): Pick<Finding, "title" | "fix" | "plainExplanation"> | null {
  if (prefix === "VITE_" && reference.kind === "process.env") {
    return {
      title: `${framework} can't read process.env.${reference.name} in the browser`,
      fix: `Rename it to VITE_${reference.name.replace(/^VITE_/, "")} and read it with import.meta.env.`,
      plainExplanation: "process.env only exists on a server. Vite replaces import.meta.env.VITE_... at build time instead.",
    };
  }
  if (!reference.name.startsWith(prefix)) {
    return {
      title: `${reference.name} is missing the ${prefix} prefix`,
      fix: `Rename it to ${prefix}${reference.name} everywhere, including your host's settings.`,
      plainExplanation: `${framework} only puts variables starting with ${prefix} into the built site. Anything else is left out, so the value is undefined.`,
    };
  }
  return null;
}

export const envVars: Check = {
  id: "env-vars",
  appliesTo: (context) => context.envRefs.length > 0 && context.evidence.apps.some((app) => app.role === "frontend"),
  run(context) {
    const findings: Finding[] = [];
    const byPath = new Map(context.files.map((file) => [file.path, file]));
    const seen = new Set<string>();

    for (const reference of context.envRefs) {
      if (findings.length >= LIMITS.findingsPerCheck) break;
      if (isPlatformEnvVar(reference.name) || seen.has(reference.name)) continue;

      const file = byPath.get(reference.file);
      const app = file ? frontendAppFor(context, file) : null;
      const prefix = app ? PREFIX_BY_TYPE[app.type] : undefined;
      if (!app || !prefix || !file) continue;
      if (app.type === "nextjs" && !isClientFile(file)) continue;

      const problem = prefixProblem(reference, prefix, app.framework);
      if (!problem) continue;

      seen.add(reference.name);
      findings.push({
        checkId: "env-vars",
        severity: "blocker",
        file: reference.file,
        line: reference.line,
        evidence: `${reference.kind === "import.meta" ? "import.meta.env" : "process.env"}.${reference.name}`,
        autoFixable: false,
        ...problem,
      });
    }

    // Without a .env.example there is nothing to be missing from, and the plan
    // already lists every variable the code reads.
    if (context.envExample) {
      for (const reference of context.envRefs) {
        if (findings.length >= LIMITS.findingsPerCheck) break;
        if (isPlatformEnvVar(reference.name) || seen.has(reference.name) || context.envExample.has(reference.name)) continue;

        seen.add(reference.name);
        findings.push({
          checkId: "env-vars",
          severity: "warning",
          title: `${reference.name} is used in the code but missing from .env.example`,
          file: reference.file,
          line: reference.line,
          evidence: `${reference.name} is read here but not listed as a required variable.`,
          fix: `Add ${reference.name}= to .env.example so whoever deploys this knows to set it.`,
          autoFixable: false,
          plainExplanation: ".env.example is the checklist of values a deploy needs. A variable missing from it is the kind of thing people forget to set.",
        });
      }
    }

    return findings;
  },
};
