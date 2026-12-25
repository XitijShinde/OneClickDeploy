import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Service } from "../../shared/plan.js";
import { isAllowedCommand } from "../analyzer/commands.js";
import { readProjectFiles } from "./files.js";
import type { FetchLike } from "./github.js";
import type { RawLine } from "./logs/clean.js";
import { followVercelEvents } from "./logs/vercel.js";
import type { VercelAuth } from "./vercelAuth.js";
import { checkUrlReachable, createDeployment, getDeployment, getProject } from "./vercel.js";

// Puts one frontend on Vercel and waits for it: upload the files, follow the
// build log, and report whether it went live.

export type VercelDeployOptions = VercelAuth & {
  fetchImpl?: FetchLike;
  pollMs?: number;
  timeoutMs?: number;
  existingProject?: { id: string; name: string }; // Update this one, so its URL stays the same.
  siteName?: string; // The name the user picked for a new project.
  // Optional callback fired immediately after Vercel creates the deployment.
  onDeploymentCreated?: (deploymentId: string, projectName: string, projectId?: string | null) => void;
};

export type VercelDeployResult = {
  projectName: string;
  projectId?: string | null;
  deploymentId?: string;
  status: "live" | "failed";
  url: string | null;
  error?: string;
  protectionDetected?: boolean; // True when Vercel asks visitors to sign in.
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Vercel project names are lowercase, and the suffix lets a project be redeployed.
export function vercelProjectName(projectName: string): string {
  const base = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `${base || "project"}-${crypto.randomBytes(3).toString("hex")}`;
}

// Deploying to a name that already exists would replace that other site, so the
// picked name is only used when Vercel says there is no such project.
async function newProjectName(projectName: string, options: VercelDeployOptions): Promise<string> {
  const { siteName } = options;
  if (!siteName) return vercelProjectName(projectName);
  const unused = await getProject(options.token, siteName, options.teamId, options.fetchImpl).then((found) => found === null, () => false);
  return unused ? siteName : vercelProjectName(siteName);
}

// Read from package.json, because a full-stack plan's type doesn't say which
// frontend framework it is.
export function frameworkOf(frontendDir: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(frontendDir, "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return "nextjs";
    if (deps["react-scripts"]) return "create-react-app";
    if (deps.vite) return "vite";
  } catch {
    // No package.json: plain HTML.
  }
  return null;
}

function checkCommand(command: string | null): string | null {
  if (command && !isAllowedCommand(command)) {
    throw new Error(`The command "${command.slice(0, 80)}" isn't one we allow, so we won't send it to Vercel.`);
  }
  return command;
}

export async function deployToVercel(
  input: { projectDir: string; projectName: string; service: Service; env: Record<string, string> },
  options: VercelDeployOptions,
  hooks: { onUploaded?: () => void; onLines: (lines: RawLine[]) => void },
): Promise<VercelDeployResult> {
  const { service } = input;
  const files = readProjectFiles(input.projectDir, service.rootDirectory);
  if (files.length === 0) throw new Error("We found no files to upload for the frontend.");

  const name = options.existingProject?.name ?? (await newProjectName(input.projectName, options));
  const created = await createDeployment(options.token, {
    name,
    projectId: options.existingProject?.id,
    files,
    env: input.env,
    teamId: options.teamId,
    fetchImpl: options.fetchImpl,
    projectSettings: {
      framework: frameworkOf(path.join(input.projectDir, service.rootDirectory)),
      installCommand: checkCommand(service.installCommand),
      buildCommand: checkCommand(service.buildCommand),
      outputDirectory: service.outputDirectory,
    },
  });
  options.onDeploymentCreated?.(created.id, name, created.projectId ?? null);
  hooks.onUploaded?.();

  const follower = followVercelEvents(created.id, new Date(0), hooks.onLines, {
    token: options.token,
    teamId: options.teamId,
    fetchImpl: options.fetchImpl,
    intervalMs: options.pollMs,
  });

  try {
    const finished = await waitForDeployment(created.id, options);
    const verifiedProjectId = finished.projectId ?? created.projectId ?? null;
    if (finished.status !== "ready") {
      return {
        projectName: name,
        projectId: verifiedProjectId,
        deploymentId: created.id,
        status: "failed",
        url: null,
        error: finished.error,
      };
    }
    const reach = finished.url ? await checkUrlReachable(finished.url, options.fetchImpl) : null;
    return {
      projectName: name,
      projectId: verifiedProjectId,
      deploymentId: created.id,
      status: "live",
      url: finished.url,
      protectionDetected: reach?.protectionDetected,
    };
  } finally {
    await follower.stop();
  }
}

async function waitForDeployment(id: string, options: VercelDeployOptions) {
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
  let failedChecks = 0;

  while (Date.now() < deadline) {
    try {
      const current = await getDeployment(options.token, id, options.teamId, options.fetchImpl);
      failedChecks = 0;
      if (current.status === "ready" || current.status === "error") {
        return {
          status: current.status,
          url: current.url,
          error: current.error ?? undefined,
          projectId: current.projectId ?? null,
        };
      }
    } catch (error) {
      // One bad reply isn't a failed deploy; several in a row are.
      if (++failedChecks >= 5) throw error;
    }
    await sleep(options.pollMs ?? 3_000);
  }

  return { status: "error" as const, url: null, error: "The Vercel build didn't finish in ten minutes.", projectId: null };
}
