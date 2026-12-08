import { PLATFORMS, type Explanation, type Plan, type ProjectType, type Readiness, type Service } from "../../shared/plan.js";
import { enabledPlatforms } from "./config.js";
import { DOCKERFILE_PATH, generateDockerfile } from "./dockerfile.js";
import type { AppCandidate, Evidence } from "./evidence.js";
import type { ScanResult } from "./scan.js";

export type PlanInput = {
  summary: string;
  projectType: ProjectType;
  services: Service[];
  reasons: string[];
  alternatives: Plan["recommendation"]["alternatives"];
  confidence: Plan["confidence"];
  warnings: string[];
  needsReview: boolean;
  analysis: Plan["analysis"];
  explanation?: Explanation;
  readiness?: Readiness;
};

export const DATABASE_NAMES = { postgres: "Postgres", mysql: "MySQL", mongodb: "MongoDB", sqlite: "SQLite" };
export const PLATFORM_NAMES = { vercel: "Vercel", render: "Render", neon: "Neon" };
const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");
const joinParts = (parts: string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

function toService(app: AppCandidate): Service {
  const dockerfile = generateDockerfile(app);

  return {
    role: app.role,
    platform: app.role === "frontend" ? "vercel" : "render",
    rootDirectory: app.dir,
    installCommand: app.installCommand,
    buildCommand: app.buildCommand,
    outputDirectory: app.outputDirectory,
    startCommand: app.startCommand,
    // Docker only applies when a Dockerfile was really generated.
    runtime: dockerfile ? "docker" : app.runtime === "docker" ? "python" : app.runtime,
    ...(app.apiUrlEnvVar ? { apiUrlEnvVar: app.apiUrlEnvVar } : {}),
    ...(dockerfile ? { dockerfile, dockerfilePath: DOCKERFILE_PATH } : {}),
  };
}

export function decideWithRules(evidence: Evidence, fileCount: number) {
  const services = evidence.apps.map(toService);
  const frontend = evidence.apps.find((app) => app.role === "frontend");
  const backend = evidence.apps.find((app) => app.role === "backend");
  const reasons: string[] = [];
  const alternatives: Plan["recommendation"]["alternatives"] = [];
  const warnings: string[] = [];

  if (frontend) {
    reasons.push(
      frontend.type === "nextjs"
        ? "Vercel supports Next.js with no extra server setup."
        : "Vercel is a direct fit for a frontend that builds to static files.",
    );
    if (frontend.type !== "nextjs") {
      alternatives.push({ platform: "render", why: "Render static sites would also work, but Vercel needs less setup here." });
    }
  }

  if (backend) {
    reasons.push(`Render fits a long-running ${backend.framework} server.`);
    services.sort((a, b) => Number(b.role === "frontend") - Number(a.role === "frontend"));
  }

  if (evidence.database === "postgres") {
    services.push({
      role: "database",
      platform: "neon",
      rootDirectory: ".",
      installCommand: null,
      buildCommand: null,
      outputDirectory: null,
      startCommand: null,
    });
    reasons.push("Neon can create the Postgres database and return its connection URL.");
  } else if (evidence.database === "mongodb" || evidence.database === "mysql") {
    warnings.push(`This project uses ${evidence.database === "mongodb" ? "MongoDB" : "MySQL"}, which Neon doesn't host, so it needs an external database.`);
  } else if (evidence.database === "sqlite") {
    warnings.push("SQLite stores data in a local file, which may be lost when a hosted app restarts or redeploys.");
  }

  if (evidence.localhostFiles.length > 0) {
    warnings.push(`The frontend calls localhost, which won't work once deployed. Check ${evidence.localhostFiles.join(", ")}.`);
  }

  const projectType: ProjectType = frontend && backend ? "fullstack" : (evidence.apps[0]?.type ?? "unknown");
  const parts = [
    frontend && `${article(frontend.framework)} ${frontend.framework} frontend${frontend.dir === "." ? "" : ` in ${frontend.dir}/`}`,
    backend && `${article(backend.framework)} ${backend.framework} backend${backend.dir === "." ? "" : ` in ${backend.dir}/`}`,
    evidence.database && evidence.database !== "unknown" && `a ${DATABASE_NAMES[evidence.database]} database`,
  ].filter(Boolean);
  const where = [...new Set(services.map((s) => `${s.platform[0].toUpperCase()}${s.platform.slice(1)}`))].join(", ");
  const summary = [
    parts.length > 0 ? `${evidence.projectName} has ${joinParts(parts as string[])}.` : `The rules couldn't identify how ${evidence.projectName} runs.`,
    evidence.description && `${evidence.description.replace(/[.!?]+$/, "")}.`,
    `Scanned ${fileCount} project files.`,
    where && `Recommended: ${where}.`,
  ].filter(Boolean).join(" ");

  return {
    summary,
    projectType,
    services,
    reasons,
    alternatives,
    warnings,
    unclear: evidence.unclearReasons.length > 0,
  };
}

// The single place where a final plan is built, for both rules and Claude.
export function buildPlan(input: PlanInput, evidence: Evidence, withheldSecretFiles: string[], scan: ScanResult): Plan {
  const warnings = [...input.warnings];
  if (withheldSecretFiles.length > 0) {
    warnings.push(`Secret files were found and not used: ${withheldSecretFiles.slice(0, 5).join(", ")}. Add those values as environment variables when deploying.`);
  }

  const enabled = enabledPlatforms();
  const unavailable = [...new Set(input.services.map((s) => s.platform))].filter((platform) => !enabled.includes(platform));
  for (const platform of unavailable) warnings.push(`${platform[0].toUpperCase()}${platform.slice(1)} is recommended, but we can't deploy to it yet.`);

  const primary = input.services.find((s) => s.role === "frontend") ?? input.services.find((s) => s.role === "backend");
  const platform = primary?.platform === "vercel" || primary?.platform === "render" ? primary.platform : null;
  const needsReview = input.needsReview || input.confidence === "low" || !primary;

  return {
    projectName: evidence.projectName.slice(0, 100),
    projectType: input.projectType,
    summary: input.summary.slice(0, 1000),
    platform,
    rootDirectory: primary?.rootDirectory ?? ".",
    installCommand: primary?.installCommand ?? null,
    buildCommand: primary?.buildCommand ?? null,
    outputDirectory: primary?.outputDirectory ?? null,
    startCommand: primary?.startCommand ?? null,
    services: input.services.slice(0, 5),
    databaseType: evidence.database,
    requiredEnvVars: evidence.envVars,
    recommendation: { reasons: input.reasons.slice(0, 8), alternatives: input.alternatives.slice(0, 4) },
    confidence: input.confidence,
    evidence: [
      ...evidence.apps.flatMap((app) => app.evidence),
      ...(evidence.databaseEvidence ? [evidence.databaseEvidence] : []),
      ...evidence.unclearReasons,
      `Scanned ${scan.files.length} files.`,
    ].map((line) => line.slice(0, 300)).slice(0, 20),
    warnings: warnings.map((line) => line.slice(0, 300)).slice(0, 20),
    supported: !needsReview && unavailable.length === 0,
    needsReview,
    enabledPlatforms: PLATFORMS.filter((name) => enabled.includes(name)),
    ...(input.explanation ? { explanation: input.explanation } : {}),
    ...(input.readiness ? { readiness: input.readiness } : {}),
    analysis: input.analysis,
  };
}
