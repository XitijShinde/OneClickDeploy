import { PLATFORMS, type Explanation, type Plan, type ProjectType, type Readiness, type Service } from "../../shared/plan.js";
import { detectAiStack, implicitAiKeys, isAiKeyName } from "./aiStack.js";
import { blueprintFor, readBlueprint, type Blueprint } from "./blueprint.js";
import { enabledPlatforms } from "./config.js";
import { DOCKERFILE_PATH, generateDockerfile } from "./dockerfile.js";
import type { AppCandidate, Evidence } from "./evidence.js";
import { pythonVersionFor } from "./python.js";
import { buildVerdict } from "./readiness/verdict.js";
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
  // A website the backend serves needs no host of its own.
  const services = evidence.apps.filter((app) => !app.servedBy).map(toService);
  const website = evidence.apps.find((app) => app.role === "frontend");
  const frontend = website?.servedBy ? undefined : website;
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
    if (backend.serves) reasons.push(`The ${backend.framework} server also serves the built ${backend.serves} site, so both share one address and nothing goes to Vercel.`);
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

  const projectType: ProjectType = website && backend ? "fullstack" : (evidence.apps[0]?.type ?? "unknown");
  const parts = [
    website && `${article(website.framework)} ${website.framework} frontend${website.dir === "." ? "" : ` in ${website.dir}/`}`,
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

// render.yaml settings for a Render backend, matched by folder. Its commands
// already passed the allowlist when the file was read. A backend built from
// our generated Dockerfile keeps its Docker build and takes only the extras.
export function applyBlueprint(services: Service[], blueprint: Blueprint | null): Service[] {
  if (!blueprint || blueprint.web.length === 0) return services;
  const backends = services.filter((service) => service.role === "backend" && service.platform === "render");

  return services.map((service) => {
    if (!backends.includes(service)) return service;
    const web =
      blueprint.web.find((item) => item.rootDir === service.rootDirectory) ??
      (backends.length === 1 && blueprint.web.length === 1 ? blueprint.web[0] : undefined);
    if (!web) return service;

    const extras = {
      ...(web.healthCheckPath ? { healthCheckPath: web.healthCheckPath } : {}),
      ...(web.fixedEnv.length > 0 ? { fixedEnv: web.fixedEnv } : {}),
    };
    if (service.runtime === "docker") return { ...service, ...extras };
    return {
      ...service,
      ...(web.installCommand ? { installCommand: web.installCommand, buildCommand: web.buildCommand } : {}),
      ...(web.startCommand ? { startCommand: web.startCommand } : {}),
      ...extras,
    };
  });
}

// The settings a backend reads to reach its database, such as DATABASE_URL,
// MONGO_URI or DB_PASSWORD. Public names never count: a website can't hold one.
const DATABASE_SETTING =
  /^(?!VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_)(?:[A-Z0-9]+_)*(DATABASE|DB|MONGO|MONGODB|ATLAS|POSTGRES|POSTGRESQL|PG|MYSQL|SQLALCHEMY_DATABASE)_(URL|URI|CONNECTION_STRING|CONN_STRING|DSN|HOST|USER|USERNAME|PASSWORD|PASS|NAME)$/;

/**
 * Database settings that must be typed before Deploy. Only for a database
 * someone else hosts (Postgres, MongoDB, MySQL): SQLite lives in a file.
 */
export function databaseSettings(database: Evidence["database"], envVars: string[]): string[] {
  if (database !== "postgres" && database !== "mongodb" && database !== "mysql") return [];
  return envVars.filter((name) => DATABASE_SETTING.test(name));
}

// Render's default Python moves to the newest release, which older pinned
// packages have no ready-made build for. So every Python backend asks for a
// version its packages support, unless the project already chose one.
function withPythonVersion(service: Service, scan: ScanResult): Service {
  if (service.role !== "backend" || service.runtime !== "python") return service;
  if (service.fixedEnv?.some((item) => item.key === "PYTHON_VERSION")) return service;
  const version = pythonVersionFor(scan, service.rootDirectory);
  if (!version) return service;
  return { ...service, fixedEnv: [...(service.fixedEnv ?? []).slice(0, 19), { key: "PYTHON_VERSION", value: version }] };
}

/** Why there's nothing to deploy, in one specific sentence. */
function whyNotDeployable(evidence: Evidence, unavailable: string[], hasTarget: boolean): string {
  if (unavailable.length > 0) return `Deploying to ${unavailable.map((name) => PLATFORM_NAMES[name as "vercel"] ?? name).join(" and ")} is switched off on this site.`;
  const reason = evidence.unclearReasons.find((line) => line !== "No deployable app was found by the rules.");
  if (reason) return reason;
  return hasTarget ? "We couldn't work out reliably how this project starts." : "We couldn't find a website or a server to run in this project.";
}

// The score, the badge and the Deploy button all read readiness, so a project
// we can't deploy must be a blocker there. Otherwise the page says "Ready to
// deploy, 100" beside a button that is off.
function withDeployTarget(readiness: Readiness | undefined, supported: boolean, why: string): Readiness | undefined {
  if (!readiness) return undefined;
  const checks = readiness.checks && [...readiness.checks, { id: "deploy-target", status: supported ? ("pass" as const) : ("fail" as const) }];
  if (supported) return { ...readiness, ...(checks ? { checks } : {}) };
  // More specific blockers come first, so the page names those first.
  const blockers = readiness.findings.filter((finding) => finding.severity === "blocker");
  const findings = [
    ...blockers,
    {
      checkId: "deploy-target",
      severity: "blocker" as const,
      title: `We can't deploy this yet: ${why[0].toLowerCase() === "w" ? why[0].toLowerCase() + why.slice(1) : why}`.replace(/\.$/, "").slice(0, 300),
      fix: "Make sure the zip holds the whole project, with a package.json or requirements.txt, and one clear file that starts it. Then upload it again.",
      autoFixable: false,
      plainExplanation: "A host needs to know what to build and what to start. We couldn't work that out for this project, so Deploy stays off.",
    },
    ...readiness.findings.filter((finding) => finding.severity !== "blocker"),
  ].slice(0, 50);
  return { ...buildVerdict(findings), findings, ...(checks ? { checks } : {}) };
}

// The single place where a final plan is built, for both rules and Claude.
export function buildPlan(input: PlanInput, evidence: Evidence, withheldSecretFiles: string[], scan: ScanResult): Plan {
  const warnings = [...input.warnings];
  const blueprint = readBlueprint(scan);
  const aiProfile = detectAiStack(scan);
  if (blueprint) warnings.push(...blueprint.notes);

  const services = applyBlueprint(input.services, blueprint).slice(0, 5).map((service) => withPythonVersion(service, scan));
  const fixed = new Set(services.flatMap((service) => service.fixedEnv ?? []).map((item) => item.key));
  const generated = blueprint?.generated ?? [];
  // Only a backend can keep a provider key private, so only a backend gets one added.
  const hasBackend = services.some((service) => service.role === "backend");
  const implicit = hasBackend ? implicitAiKeys(aiProfile, evidence.envVars) : [];
  const requiredEnvVars = [...new Set([...evidence.envVars, ...implicit, ...(blueprint?.secrets ?? []), ...generated])]
    .filter((name) => !fixed.has(name))
    .slice(0, 100);
  // AI provider keys, database settings and render.yaml secrets must be typed before Deploy.
  // A public name (VITE_ and the like) is never required: it would put the key on the website.
  const databaseKeys = databaseSettings(evidence.database, requiredEnvVars);
  const mustSetEnvVars = requiredEnvVars
    .filter((name) => !/^(VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_)/.test(name))
    .filter((name) => isAiKeyName(name) || databaseKeys.includes(name) || (blueprint?.secrets ?? []).includes(name))
    .slice(0, 30);
  if (withheldSecretFiles.length > 0) {
    warnings.push(`Secret files were found and not used: ${withheldSecretFiles.slice(0, 5).join(", ")}. Add those values as environment variables when deploying.`);
  }

  const enabled = enabledPlatforms();
  const unavailable = [...new Set(input.services.map((s) => s.platform))].filter((platform) => !enabled.includes(platform));
  for (const platform of unavailable) warnings.push(`${platform[0].toUpperCase()}${platform.slice(1)} is recommended, but we can't deploy to it yet.`);

  const primary = input.services.find((s) => s.role === "frontend") ?? input.services.find((s) => s.role === "backend");
  const platform = primary?.platform === "vercel" || primary?.platform === "render" ? primary.platform : null;
  const needsReview = input.needsReview || input.confidence === "low" || !primary;
  const supported = !needsReview && unavailable.length === 0;
  const readiness = withDeployTarget(input.readiness, supported, whyNotDeployable(evidence, unavailable, Boolean(primary)));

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
    services,
    databaseType: evidence.database,
    requiredEnvVars,
    recommendation: { reasons: input.reasons.slice(0, 8), alternatives: input.alternatives.slice(0, 4) },
    confidence: input.confidence,
    evidence: [
      ...evidence.apps.flatMap((app) => app.evidence),
      ...(evidence.databaseEvidence ? [evidence.databaseEvidence] : []),
      ...(aiProfile ? [`AI project: ${aiProfile.label}.`] : []),
      ...(blueprint ? [`Read ${blueprint.file} for the Render settings.`] : []),
      ...evidence.unclearReasons,
      `Scanned ${scan.files.length} files.`,
    ].map((line) => line.slice(0, 300)).slice(0, 20),
    warnings: warnings.map((line) => line.slice(0, 300)).slice(0, 20),
    supported,
    needsReview,
    enabledPlatforms: PLATFORMS.filter((name) => enabled.includes(name)),
    ...(aiProfile ? { aiProfile } : {}),
    ...(mustSetEnvVars.length > 0 ? { mustSetEnvVars } : {}),
    ...(generated.length > 0 ? { generatedEnvVars: generated.slice(0, 30) } : {}),
    ...renderYamlFor(evidence.projectName, services, requiredEnvVars, generated),
    ...(input.explanation ? { explanation: input.explanation } : {}),
    ...(readiness ? { readiness } : {}),
    analysis: input.analysis,
  };
}

function renderYamlFor(projectName: string, services: Service[], requiredEnvVars: string[], generated: string[]) {
  const text = blueprintFor({ projectName, services, requiredEnvVars, generatedEnvVars: generated });
  return text ? { renderYaml: text } : {};
}
