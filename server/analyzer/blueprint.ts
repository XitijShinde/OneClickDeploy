import { parse, stringify } from "yaml";
import type { Plan, Service } from "../../shared/plan.js";
import { isAllowedCommand, isSafeRelativePath } from "./commands.js";
import { isPlatformEnvVar } from "./config.js";
import { readCapped, type ScanResult } from "./scan.js";

// Render Blueprints: the render.yaml file that describes a project's services.
//
// Reading: a project that already has render.yaml tells us how its author
// deploys it, so we follow it, but only within our own rules. Every command
// must pass the allowlist, the plan is always free, only web services are
// deployed, and a secret written in the file is never used.
//
// Writing: every backend plan comes with a render.yaml the user can download,
// so they can deploy it again without us.

export type BlueprintWeb = {
  name: string;
  rootDir: string; // "." for the project root.
  runtime: "python" | "node";
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  healthCheckPath: string | null;
  fixedEnv: { key: string; value: string }[];
};

export type Blueprint = {
  file: string;
  web: BlueprintWeb[];
  secrets: string[]; // "sync: false" and other values the user must type.
  generated: string[]; // "generateValue: true": filled with a random value.
  notes: string[]; // Plain-English notes about what we did differently.
};

const FILE_NAMES = ["render.yaml", "render.yml"];
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIAL|PRIVATE|DATABASE_URL|_URI$|DSN)/i;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEALTH_PATH = /^\/[\w\-./]{0,100}$/;
const MAX_SERVICES = 10;

type RawEnv = { key?: unknown; value?: unknown; sync?: unknown; generateValue?: unknown; fromDatabase?: unknown; fromService?: unknown; fromGroup?: unknown };

const asString = (value: unknown): string | null => (typeof value === "string" ? value.trim() : null);
const unique = (items: string[]) => [...new Set(items)];

function normaliseDir(raw: unknown): string | null {
  const value = asString(raw);
  if (!value || value === "." || value === "./") return ".";
  const trimmed = value.replace(/^\.\//, "").replace(/\/+$/, "");
  return isSafeRelativePath(trimmed) ? trimmed : null;
}

// "pip install -r requirements.txt && npm run build" becomes install + build,
// and only if each part is a command we allow.
function splitBuild(raw: unknown): { install: string | null; build: string | null } | null {
  const value = asString(raw);
  if (!value) return { install: null, build: null };
  const parts = value.split("&&").map((part) => part.trim()).filter(Boolean);
  if (parts.length > 2 || !parts.every(isAllowedCommand)) return null;
  return { install: parts[0] ?? null, build: parts[1] ?? null };
}

/** Reads render.yaml at the project root. Returns null when there is none. */
export function readBlueprint(scan: ScanResult): Blueprint | null {
  const file = FILE_NAMES.find((name) => scan.byPath.has(name));
  if (!file) return null;

  const blueprint: Blueprint = { file, web: [], secrets: [], generated: [], notes: [] };
  let doc: any;
  try {
    // A small file, and few aliases, so a crafted file can't blow up memory.
    doc = parse(readCapped(scan.root, file, 64 * 1024), { maxAliasCount: 50 });
  } catch {
    blueprint.notes.push(`${file} couldn't be read as YAML, so we used our own settings instead.`);
    return blueprint;
  }
  if (!doc || typeof doc !== "object") return blueprint;

  // Shared settings groups, used by services through "fromGroup".
  const groups = new Map<string, RawEnv[]>();
  for (const group of Array.isArray(doc.envVarGroups) ? doc.envVarGroups : []) {
    const name = asString(group?.name);
    if (name && Array.isArray(group.envVars)) groups.set(name, group.envVars);
  }

  if (Array.isArray(doc.databases) && doc.databases.length > 0) {
    blueprint.notes.push(`${file} asks Render for a database. We don't create databases yet, so set its connection string yourself.`);
  }

  const services: any[] = Array.isArray(doc.services) ? doc.services.slice(0, MAX_SERVICES) : [];
  for (const service of services) {
    const name = asString(service?.name) ?? "service";
    const type = asString(service?.type) ?? "web";
    const runtime = asString(service?.runtime) ?? asString(service?.env); // "env" is the older spelling.

    if (type === "worker" || type === "cron" || type === "pserv") {
      const what = { worker: "a background worker", cron: "a cron job", pserv: "a private service" }[type];
      blueprint.notes.push(`${file} has ${what} (${name}). Render has no free plan for it, so only the web service is deployed.`);
      continue;
    }
    if (type === "keyvalue" || type === "redis") {
      blueprint.notes.push(`${file} has a Key Value store (${name}). We don't create it, and Render's free one loses its data on restart.`);
      continue;
    }
    if (type !== "web") continue;

    if (runtime === "static") {
      blueprint.notes.push(`${file} has a static site (${name}). We host websites on Vercel instead.`);
      continue;
    }
    if (runtime === "docker" || runtime === "image") {
      blueprint.notes.push(`${file} builds ${name} with Docker. We only deploy Docker images we generate ourselves, so ${name} uses a normal build.`);
    }
    if (service.disk) {
      blueprint.notes.push(`${file} gives ${name} a disk. Disks aren't free, so anything ${name} saves is lost on restart.`);
    }
    const plan = asString(service.plan);
    if (plan && plan !== "free") {
      blueprint.notes.push(`${file} asks for the ${plan} plan for ${name}. We always use the free plan.`);
    }

    const rootDir = normaliseDir(service.rootDir);
    if (rootDir === null) {
      blueprint.notes.push(`${file} gives ${name} a folder outside the project, so it was skipped.`);
      continue;
    }

    const build = splitBuild(service.buildCommand);
    if (!build) blueprint.notes.push(`The build command for ${name} in ${file} isn't one we allow, so we used our own.`);
    const start = asString(service.startCommand);
    const startAllowed = start !== null && isAllowedCommand(start);
    if (start && !startAllowed) blueprint.notes.push(`The start command for ${name} in ${file} isn't one we allow, so we used our own.`);

    const health = asString(service.healthCheckPath);
    const web: BlueprintWeb = {
      name,
      rootDir,
      runtime: runtime === "node" ? "node" : "python",
      installCommand: build?.install ?? null,
      buildCommand: build?.build ?? null,
      startCommand: startAllowed ? start : null,
      healthCheckPath: health && HEALTH_PATH.test(health) && !health.includes("..") ? health : null,
      fixedEnv: [],
    };

    const envs: RawEnv[] = Array.isArray(service.envVars) ? [...service.envVars] : [];
    for (const env of [...envs]) {
      const group = asString(env?.fromGroup);
      if (group) envs.push(...(groups.get(group) ?? []));
    }
    for (const env of envs) readEnv(env, web, blueprint, file);

    blueprint.web.push(web);
  }

  blueprint.secrets = unique(blueprint.secrets);
  blueprint.generated = unique(blueprint.generated).filter((name) => !blueprint.secrets.includes(name));
  return blueprint;
}

function readEnv(env: RawEnv, web: BlueprintWeb, blueprint: Blueprint, file: string) {
  const key = asString(env?.key);
  if (!key || !ENV_KEY.test(key) || isPlatformEnvVar(key)) return;

  if (env.generateValue === true) {
    blueprint.generated.push(key);
  } else if (env.sync === false || env.fromDatabase || env.fromService) {
    if (env.fromDatabase || env.fromService) {
      blueprint.notes.push(`${key} comes from another Render resource in ${file}. Type its value on this page instead.`);
    }
    blueprint.secrets.push(key);
  } else if (env.value !== undefined && env.value !== null) {
    if (SECRET_NAME.test(key)) {
      // A secret committed to the repository: never used, always asked for.
      blueprint.notes.push(`${file} contains a value for ${key}. Secrets written in files are never used, so type it on this page.`);
      blueprint.secrets.push(key);
    } else if (web.fixedEnv.length < 20 && !web.fixedEnv.some((item) => item.key === key)) {
      web.fixedEnv.push({ key, value: String(env.value).slice(0, 500) });
    }
  }
}

// --- Writing ------------------------------------------------------------------

const slug = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";

/**
 * A render.yaml for the plan's backend, or null when there is no backend.
 * Secrets are listed with "sync: false", so Render asks for them and they are
 * never written into the file.
 */
export function blueprintFor(plan: Pick<Plan, "projectName" | "services" | "requiredEnvVars" | "generatedEnvVars">): string | null {
  const backend = plan.services.find((service) => service.role === "backend" && service.platform === "render");
  if (!backend) return null;

  const fixed = backend.fixedEnv ?? [];
  const generated = new Set(plan.generatedEnvVars ?? []);
  // With no website of its own, the backend builds the site and needs these too.
  const separateWebsite = plan.services.some((service) => service.role === "frontend");
  const frontendOnly = /^(VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_)/;

  const envVars = [
    ...fixed.map(({ key, value }) => ({ key, value })),
    ...plan.requiredEnvVars
      .filter((key) => !(separateWebsite && frontendOnly.test(key)) && !fixed.some((item) => item.key === key))
      .map((key) => (generated.has(key) ? { key, generateValue: true } : { key, sync: false })),
  ];

  const web: Record<string, unknown> = {
    type: "web",
    name: `${slug(plan.projectName)}-api`,
    runtime: backend.runtime === "docker" ? "docker" : backend.runtime === "python" ? "python" : "node",
    plan: "free",
    ...(backend.rootDirectory !== "." ? { rootDir: backend.rootDirectory } : {}),
    ...(backend.runtime === "docker"
      ? { dockerfilePath: `./${backend.dockerfilePath ?? "Dockerfile"}` }
      : {
          ...(buildCommandOf(backend) ? { buildCommand: buildCommandOf(backend) } : {}),
          ...(backend.startCommand ? { startCommand: backend.startCommand } : {}),
        }),
    ...(backend.healthCheckPath ? { healthCheckPath: backend.healthCheckPath } : {}),
    ...(envVars.length > 0 ? { envVars } : {}),
  };

  const header = [
    "# Render Blueprint made by One-Click Deploy.",
    "# Put this file at the root of your repository, then in Render choose",
    "# New > Blueprint and pick the repository.",
    "# Settings marked \"sync: false\" are asked for when you create it.",
    ...(backend.runtime === "docker" ? ["# This backend needs a Dockerfile: download it from the plan too."] : []),
    "",
  ].join("\n");

  const text = header + stringify({ services: [web] }, { lineWidth: 0 });
  return text.length <= 8000 ? text : null;
}

function buildCommandOf(service: Service): string | null {
  const parts = [service.installCommand, service.buildCommand].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" && ") : null;
}
