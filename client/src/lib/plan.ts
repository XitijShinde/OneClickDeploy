import type { Finding, Plan, Service } from "../../../shared/plan";
import { hasDeployableBackend, hasDeployableFrontend } from "./platforms";

// Plain-English facts about a plan, shared by the Results screens.

export const PLATFORM_NAMES = { vercel: "Vercel", render: "Render", neon: "Neon" } as const;
export const ROLE_NAMES = { frontend: "Frontend", backend: "Backend", database: "Database" } as const;

export const folderOf = (service: Service) => (service.rootDirectory === "." ? "project root" : `${service.rootDirectory}/`);

// Backend first, then the frontend, then the database: the order they deploy in.
export function inDeployOrder(services: Service[]): Service[] {
  const rank = { backend: 0, frontend: 1, database: 2 };
  return [...services].sort((a, b) => rank[a.role] - rank[b.role]);
}

// The opening of an explanation: whole sentences, long enough to say something.
export function firstSentence(text: string, minLength = 60): string {
  const sentences = text.trim().match(/[^.!?]+[.!?]+(\s|$)/g) ?? [text];
  let result = "";
  for (const sentence of sentences) {
    result += sentence;
    if (result.trim().length >= minLength) break;
  }
  return result.trim();
}

export const blockersOf = (findings: Finding[]) => findings.filter((finding) => finding.severity === "blocker");
export const warningsOf = (findings: Finding[]) => findings.filter((finding) => finding.severity === "warning");

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
export const countLine = (findings: Finding[]) =>
  `${plural(blockersOf(findings).length, "blocker")} · ${plural(warningsOf(findings).length, "warning")}`;

// Settings we fill in ourselves during the deploy, so the user is never asked.
export function automaticSettings(plan: Plan): string[] {
  const auto = new Set<string>();
  if (plan.requiredEnvVars.includes("FRONTEND_URL") && hasDeployableFrontend(plan)) auto.add("FRONTEND_URL");
  if (hasDeployableBackend(plan)) {
    for (const service of plan.services) if (service.apiUrlEnvVar) auto.add(service.apiUrlEnvVar);
  }
  return [...auto];
}

export function settingsToAsk(plan: Plan): string[] {
  const auto = automaticSettings(plan);
  const generated = plan.generatedEnvVars ?? [];
  return plan.requiredEnvVars.filter((name) => !auto.includes(name) && !generated.includes(name));
}

// Names built into the website's code, which every visitor can read.
export const isPublicSetting = (name: string) => /^(VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_)/.test(name);

/** Where to get a free database for this plan's settings, or null. */
export function databaseHint(plan: Plan): string | null {
  if (plan.databaseType === "postgres") return "Create a free Postgres database on Neon (neon.tech) and paste its connection string.";
  if (plan.databaseType === "mongodb") return "Create a free cluster on MongoDB Atlas and paste its connection string.";
  if (plan.databaseType === "mysql") return "Create a MySQL database with a hosted provider and paste its connection details.";
  return null;
}

// Mirrors the server's rule in analyzer/rules.ts (databaseSettings).
export const isDatabaseSetting = (name: string) =>
  /(^|_)(DATABASE|DB|MONGO|MONGODB|ATLAS|POSTGRES|POSTGRESQL|PG|MYSQL)_(URL|URI|CONNECTION_STRING|CONN_STRING|DSN|HOST|USER|USERNAME|PASSWORD|PASS|NAME)$/.test(name);

/** Required settings (AI keys, database settings, render.yaml secrets) that are still blank. */
export function missingRequired(plan: Plan, values: Record<string, string>): string[] {
  return (plan.mustSetEnvVars ?? []).filter((name) => !values[name]?.trim());
}

/** Plain settings from render.yaml, such as PYTHON_VERSION, set for the user. */
export function fixedSettings(plan: Plan): { key: string; value: string }[] {
  return plan.services.flatMap((service) => service.fixedEnv ?? []);
}

export type DeployPlan = { backend: boolean; website: boolean; label: string; canDeploy: boolean; reason?: string };

export function deployPlanOf(plan: Plan, vercelConnected: boolean, missing: string[] = []): DeployPlan {
  const backend = hasDeployableBackend(plan);
  const hasFrontend = hasDeployableFrontend(plan);
  const website = hasFrontend && vercelConnected;
  const blockers = blockersOf(plan.readiness?.findings ?? []);
  const notReady = plan.readiness?.verdict === "not_ready";
  const label = backend && website ? "Deploy both parts" : website ? "Deploy website" : backend ? "Deploy backend" : "Deploy";

  const reason = notReady
    ? `Fix this first: ${blockers[0]?.title ?? "the blockers listed here"}.`
    : !plan.supported
      ? "We couldn't work out how to deploy this project."
      : !backend && !website
        ? "Connect your Vercel account to deploy this website."
        : missing.length > 0
          ? `Type a value for ${missing.join(", ")} in Env variables first. The app can't start without ${missing.length === 1 ? "it" : "them"}.`
          : undefined;
  return { backend, website, label, canDeploy: !reason, reason };
}

/** The badge beside the score. "Ready to deploy" only ever appears when the
 *  Deploy button is on, because both come from the same answer. */
export function badgeFor(plan: Plan, canDeploy: boolean): string {
  if (plan.readiness?.verdict === "not_ready" || !plan.supported) return "Not ready yet";
  if (!canDeploy) return "Almost ready";
  return warningsOf(plan.readiness?.findings ?? []).length > 0 ? "Ready, with warnings" : "Ready to deploy";
}

// A rough guide for the tab bar, from what Render and Vercel usually take.
export function estimateMinutes(deploy: DeployPlan): number {
  return (deploy.backend ? 2 : 0) + (deploy.website ? 1 : 0) || 1;
}

export function analyzedFiles(plan: Plan): number | null {
  const line = plan.evidence.find((item) => /^Scanned \d+ files/.test(item));
  return line ? Number(line.match(/\d+/)![0]) : null;
}

/** Saves the plan's render.yaml through the browser's normal download. */
export function downloadRenderYaml(plan: Plan): void {
  if (!plan.renderYaml) return;
  const url = URL.createObjectURL(new Blob([plan.renderYaml], { type: "text/yaml" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "render.yaml";
  link.click();
  URL.revokeObjectURL(url);
}
