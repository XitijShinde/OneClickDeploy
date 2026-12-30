import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Plan } from "../../shared/plan.js";
import { scanProject } from "../analyzer/scan.js";
import type { DashboardRepository, ProjectRecord } from "../db/repository.js";
import { ProjectManagerError, assertAccountMatchesProject } from "../projects/manager.js";
import { backendsOf, frontendsOf, type UpdateTarget } from "./deployAll.js";
import { readService } from "./render.js";
import { getProject, listEnvNames } from "./vercel.js";
import type { VercelAuth } from "./vercelAuth.js";

// Someone comes back with a changed zip. This file answers two questions: is it
// a project they already deployed, and if so, where does it run, so the new
// code can go to the same place and keep the same link?

// How much of the code must be unchanged for two zips to be the same project.
const SAME_PROJECT = 0.5;

/**
 * One hash per file. Paths are left out, so renaming the zip or its top folder
 * changes nothing. Only hashes are stored, never code.
 */
export function fingerprintOf(projectDir: string): string[] {
  const hashes = scanProject(projectDir)
    .files.filter((file) => file.size > 0)
    .map((file) => crypto.createHash("sha1").update(fs.readFileSync(path.join(projectDir, file.path))).digest("hex"));
  return [...new Set(hashes)];
}

/** The share of files two projects have in common, from 0 to 1. */
export function similarity(a: string[], b: string[]): number {
  const other = new Set(b);
  return a.filter((hash) => other.has(hash)).length / Math.max(a.length, b.length, 1);
}

// "My-App (2).zip" and "my-app-main" are both "my-app".
export function plainName(name: string): string {
  return name.toLowerCase().replace(/\.zip$/, "").replace(/\s*\(\d+\)$/, "").replace(/-(main|master)$/, "").trim();
}

const fingerprintFile = (dataDir: string, projectId: string) => path.join(dataDir, "fingerprints", `${projectId}.json`);

export function saveFingerprint(dataDir: string, projectId: string, projectDir: string): void {
  const file = fingerprintFile(dataDir, projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(fingerprintOf(projectDir)));
}

export function deleteFingerprint(dataDir: string, projectId: string): void {
  fs.rmSync(fingerprintFile(dataDir, projectId), { force: true });
}

function readFingerprint(dataDir: string, projectId: string): string[] {
  try {
    return JSON.parse(fs.readFileSync(fingerprintFile(dataDir, projectId), "utf8"));
  } catch {
    return []; // Deployed before fingerprints existed, so only its name can match.
  }
}

export type PreviousProject = { id: string; name: string; lastDeployedAt: string | null; liveUrl: string | null };

/** The user's own project that this upload is a new version of, if there is one. */
export async function findPreviousProject(
  repo: DashboardRepository,
  dataDir: string,
  userId: string,
  upload: { name: string; projectDir: string },
): Promise<PreviousProject | null> {
  const { items } = await repo.listProjects(userId, { lifecycle: "active", sort: "newest", pageSize: 50 });
  const projects = items.filter((item) => item.providerState !== "deleted");
  if (projects.length === 0) return null;

  const fingerprint = fingerprintOf(upload.projectDir);
  const best = projects
    .map((project) => ({ project, score: similarity(fingerprint, readFingerprint(dataDir, project.id)) }))
    .sort((a, b) => b.score - a.score)[0];
  const match =
    best.score >= SAME_PROJECT ? best.project : projects.find((project) => plainName(project.name) === plainName(upload.name));
  if (!match) return null;

  const { frontend, backend } = match.components;
  return {
    id: match.id,
    name: match.name,
    lastDeployedAt: match.latestDeploymentAt,
    liveUrl: frontend?.liveUrl ?? backend?.liveUrl ?? null,
  };
}

export type ProjectUpdate = {
  project: ProjectRecord;
  target: UpdateTarget;
  keptEnv: Record<string, string>; // Backend settings already saved on Render.
  savedNames: Set<string>; // Every setting that may be left blank.
};

const cannotUpdate = (reason: string) =>
  new ProjectManagerError(`${reason} Go back and choose "Deploy as new project" instead.`, 409, "cannot_update");

/** Checks that the user's project can take the new code, and finds where it runs. */
export async function resolveUpdate(
  repo: DashboardRepository,
  userId: string,
  projectId: string,
  plan: Plan,
  vercel: VercelAuth | null,
): Promise<ProjectUpdate> {
  const found = await repo.getProjectWithDeployments?.(userId, projectId);
  if (!found) throw new ProjectManagerError("We couldn't find that project in your dashboard.", 404, "not_found");
  const { project } = found;
  if (project.archivedAt) throw cannotUpdate("That project is archived.");
  if (project.providerState === "deleted") throw cannotUpdate("That project's website was deleted.");

  const newestFirst = [...found.deployments].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const target: UpdateTarget = {};
  let keptEnv: Record<string, string> = {};
  const savedNames = new Set<string>();

  const site = newestFirst.find((row) => row.provider === "vercel" && (row.vercelProjectId || row.providerResourceId));
  const siteId = project.vercelProjectId ?? site?.vercelProjectId ?? project.vercelProjectName ?? site?.providerResourceId;
  if (siteId && frontendsOf(plan).length > 0) {
    if (!vercel) throw new ProjectManagerError("Connect your Vercel account to update this project's website.", 401, "vercel_required");
    assertAccountMatchesProject(vercel, project, site);
    const live = await getProject(vercel.token, siteId, vercel.teamId);
    if (!live) throw cannotUpdate("That project's website no longer exists on Vercel.");
    target.vercel = { id: live.id, name: live.name };
    for (const name of await listEnvNames(vercel.token, live.id, vercel.teamId)) savedNames.add(name);
  }

  const serviceId = newestFirst.find((row) => row.provider === "render" && row.providerResourceId)?.providerResourceId;
  const [backend] = backendsOf(plan);
  if (serviceId && backend) {
    if (serviceId === process.env.RENDER_FALLBACK_SERVICE_ID) throw cannotUpdate("That backend runs on the shared demo service.");
    const service = await readService(serviceId);
    if (!service) throw cannotUpdate("That project's backend no longer exists on Render.");
    if (service.repoOwner.toLowerCase() !== (process.env.GITHUB_OWNER ?? "").toLowerCase()) {
      throw cannotUpdate("That backend's code isn't stored in our GitHub account.");
    }
    if (service.runtime !== (backend.runtime ?? "node")) throw cannotUpdate("The new backend uses a different language or setup.");

    const { FRONTEND_URL: frontendUrl, ...rest } = service.envVars;
    // Plain values from render.yaml come from the new zip, not the old service.
    for (const { key } of backend.fixedEnv ?? []) delete rest[key];
    keptEnv = rest;
    for (const name of Object.keys(service.envVars)) savedNames.add(name);
    target.render = { serviceId, repoName: service.repoName, branch: service.branch, ...(frontendUrl ? { frontendUrl } : {}) };
  }

  if (!target.vercel && !target.render) throw cannotUpdate("That project was never fully deployed, so there is nothing to update.");
  return { project, target, keptEnv, savedNames };
}
