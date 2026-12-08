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
  return plan.requiredEnvVars.filter((name) => !auto.includes(name));
}

export type DeployPlan = { backend: boolean; website: boolean; label: string; canDeploy: boolean; reason?: string };

export function deployPlanOf(plan: Plan, vercelConnected: boolean): DeployPlan {
  const backend = hasDeployableBackend(plan);
  const hasFrontend = hasDeployableFrontend(plan);
  const website = hasFrontend && vercelConnected;
  const notReady = plan.readiness?.verdict === "not_ready";
  const label = backend && website ? "Deploy both parts" : website ? "Deploy website" : backend ? "Deploy backend" : "Deploy";

  const reason = notReady
    ? "Fix the blockers first. Deploy unlocks once every blocker is gone."
    : !plan.supported
      ? "We can't deploy every part of this project yet."
      : !backend && !website
        ? "Connect your Vercel account to deploy this website."
        : undefined;
  return { backend, website, label, canDeploy: !reason, reason };
}

// A rough guide for the tab bar, from what Render and Vercel usually take.
export function estimateMinutes(deploy: DeployPlan): number {
  return (deploy.backend ? 2 : 0) + (deploy.website ? 1 : 0) || 1;
}

export function analyzedFiles(plan: Plan): number | null {
  const line = plan.evidence.find((item) => /^Scanned \d+ files/.test(item));
  return line ? Number(line.match(/\d+/)![0]) : null;
}
