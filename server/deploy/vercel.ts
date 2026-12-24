import crypto from "node:crypto";
import type { ProjectFile } from "./files.js";
import type { FetchLike } from "./github.js";

const VERCEL_API_BASE = "https://api.vercel.com";
// Vercel serverless/API request body limit is 4.5 MB; switch to /v2/files above 3.5 MB.
export const INLINE_PAYLOAD_LIMIT_BYTES = 3_500_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export type DeploymentStatus = "queued" | "building" | "ready" | "error";

export type VercelProjectSettings = {
  framework?: string | null;
  installCommand?: string | null;
  buildCommand?: string | null;
  outputDirectory?: string | null;
};

export type CreateDeploymentInput = {
  name: string;
  projectId?: string; // Set when updating, so the site keeps its URL.
  files: ProjectFile[];
  projectSettings: VercelProjectSettings;
  env?: Record<string, string>;
  teamId?: string;
  fetchImpl?: FetchLike; // Tests pass a fake one.
};

export type CreateDeploymentResult = {
  id: string;
  url: string | null;
  status: DeploymentStatus;
  projectId?: string | null;
  name?: string | null;
};

export type RedeployDeploymentInput = {
  deploymentId: string;
  name?: string | null;
  projectId?: string | null;
  target?: "production" | "preview";
  teamId?: string;
  fetchImpl?: FetchLike;
};

export type GetDeploymentResult = {
  id: string;
  status: DeploymentStatus;
  readyState?: string | null;
  url: string | null;
  error: string | null;
  projectId?: string | null;
  name?: string | null;
  deletedAt?: number | null;
};

export type VercelProjectInfo = {
  id: string;
  name: string;
  accountId: string | null;
};

export type DeleteProjectResult = {
  deleted: true;
  alreadyAbsent: boolean;
};

export type VercelTeam = {
  id: string;
  slug: string;
  name: string;
};

export type ReachabilityResult = {
  reachable: boolean;
  protectionDetected: boolean;
};

export class VercelApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterSec: number | null;

  constructor(
    message: string,
    status: number,
    code: string | null = null,
    retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = "VercelApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

function buildUrl(
  pathname: string,
  teamId?: string,
  extraParams?: Record<string, string>,
): string {
  const url = new URL(`${VERCEL_API_BASE}${pathname}`);
  if (teamId) url.searchParams.set("teamId", teamId);
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  if (init.signal) return fetchImpl(url, init);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new VercelApiError("Vercel took too long to respond. Please try again.", 504, "timeout");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function parseRetryAfter(res: Response): number | null {
  const raw = res.headers?.get?.("retry-after");
  if (!raw) return null;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.min(3600, Math.ceil(numeric));
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.min(3600, Math.max(0, Math.ceil((dateMs - Date.now()) / 1000)));
  }
  return null;
}

function normalizeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  return trimmed.startsWith("http://") || trimmed.startsWith("https://")
    ? trimmed
    : `https://${trimmed}`;
}

export function mapReadyState(readyState: unknown): DeploymentStatus {
  switch (readyState) {
    case "BUILDING":
      return "building";
    case "READY":
      return "ready";
    case "ERROR":
    case "CANCELED":
    case "CANCELLING":
      return "error";
    case "QUEUED":
    case "INITIALIZING":
    default:
      return "queued";
  }
}

export function friendlyVercelError(
  status: number,
  code: string | null,
  rawMessage: string,
): string {
  switch (code) {
    case "forbidden":
      return "Vercel denied access. Please disconnect your Vercel account and reconnect, making sure to approve access to all projects.";
    case "unauthorized":
      return "Vercel rejected your credentials. Please sign in again or check your team permissions.";
    case "invalid_team_id":
    case "team_not_found":
      return "That Vercel team could not be found or you do not have access to it.";
    case "rate_limited":
    case "too_many_requests":
      return rawMessage || "Vercel rate limit reached. Please wait a moment and try again.";
    case "project_not_found":
      return "The Vercel project could not be found.";
    case "deployment_not_found":
      return "The deployment could not be found on Vercel.";
    default:
      break;
  }

  if (status === 401) {
    return "Your Vercel sign-in is no longer valid. Please sign in again.";
  }
  if (status === 403) {
    return "Vercel denied access. Please disconnect your Vercel account and reconnect, making sure to approve access to all projects.";
  }
  if (status === 429) {
    return rawMessage || "Vercel rate limit reached. Please wait a moment and try again.";
  }
  return rawMessage;
}

async function parseVercelError(res: Response, fallback: string): Promise<VercelApiError> {
  let code: string | null = null;
  let rawMessage = fallback;

  try {
    const body = (await res.json()) as {
      error?: { code?: string; message?: string };
      message?: string;
    };
    if (body?.error?.code) code = String(body.error.code);
    if (body?.error?.message) rawMessage = String(body.error.message);
    else if (body?.message) rawMessage = String(body.message);
  } catch {
    // Ignore JSON parse errors and keep fallback message.
  }

  return new VercelApiError(
    friendlyVercelError(res.status, code, rawMessage),
    res.status,
    code,
    res.status === 429 ? parseRetryAfter(res) : null,
  );
}

async function uploadSingleFile(
  token: string,
  file: ProjectFile,
  teamId?: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ file: string; sha: string; size: number }> {
  const buffer = Buffer.from(file.data, "base64");
  const sha = crypto.createHash("sha1").update(buffer).digest("hex");

  const res = await fetchWithTimeout(fetchImpl, buildUrl("/v2/files", teamId), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(buffer.length),
      "x-vercel-digest": sha,
    },
    body: buffer,
  }, 60_000);

  if (!res.ok) {
    throw await parseVercelError(res, `Failed to upload file "${file.file}" to Vercel.`);
  }

  return { file: file.file, sha, size: buffer.length };
}

function estimateInlineBytes(files: ProjectFile[]): number {
  let total = 0;
  for (const f of files) {
    total += f.file.length + f.data.length + 64;
  }
  return total;
}

async function ensureProjectWithEnv(
  token: string,
  projectName: string,
  env: Record<string, string>,
  framework: string | null | undefined,
  teamId?: string,
  fetchImpl: FetchLike = defaultFetch,
  exists = false,
): Promise<void> {
  const entries = Object.entries(env).filter(([, value]) => value !== "");
  if (entries.length === 0) return;

  const createProjectRes = exists ? null : await fetchImpl(buildUrl("/v10/projects", teamId), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: projectName,
      framework: framework ?? null,
    }),
  });

  // 409 means the project already exists, which is safe to ignore.
  if (createProjectRes && !createProjectRes.ok && createProjectRes.status !== 409) {
    throw await parseVercelError(createProjectRes, "Could not create Vercel project for environment variables.");
  }

  for (const [key, value] of entries) {
    const envRes = await fetchImpl(
      buildUrl(`/v10/projects/${encodeURIComponent(projectName)}/env`, teamId, { upsert: "true" }),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          key,
          value,
          type: "encrypted",
          target: ["production", "preview"],
        }),
      },
    );
    if (!envRes.ok) {
      throw await parseVercelError(envRes, `Could not set environment variable "${key}" on Vercel.`);
    }
  }
}

/**
 * Create a production deployment on Vercel.
 * Sends files inline as base64 when small, or uploads via POST /v2/files when larger.
 */
export async function createDeployment(
  token: string,
  input: CreateDeploymentInput,
): Promise<CreateDeploymentResult> {
  if (input.env) {
    await ensureProjectWithEnv(
      token,
      input.name,
      input.env,
      input.projectSettings.framework,
      input.teamId,
      input.fetchImpl,
      Boolean(input.projectId),
    );
  }

  const useFileUpload = estimateInlineBytes(input.files) > INLINE_PAYLOAD_LIMIT_BYTES;

  const filesPayload = useFileUpload
    ? await Promise.all(input.files.map((f) => uploadSingleFile(token, f, input.teamId, input.fetchImpl)))
    : input.files.map((f) => ({ file: f.file, data: f.data, encoding: "base64" as const }));

  const res = await fetchWithTimeout(input.fetchImpl ?? defaultFetch, buildUrl("/v13/deployments", input.teamId), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: input.name,
      ...(input.projectId ? { project: input.projectId } : {}),
      target: "production",
      files: filesPayload,
      projectSettings: {
        framework: input.projectSettings.framework ?? null,
        installCommand: input.projectSettings.installCommand ?? null,
        buildCommand: input.projectSettings.buildCommand ?? null,
        outputDirectory: input.projectSettings.outputDirectory ?? null,
      },
    }),
  });

  if (!res.ok) {
    throw await parseVercelError(res, "Vercel rejected the deployment request.");
  }

  const data = (await res.json()) as {
    id?: string;
    url?: string;
    readyState?: string;
    projectId?: string;
    name?: string;
  };
  if (!data.id) {
    throw new VercelApiError("Vercel did not return a deployment ID.", res.status);
  }

  return {
    id: data.id,
    url: normalizeUrl(data.url),
    status: mapReadyState(data.readyState),
    ...(typeof data.projectId === "string" && data.projectId ? { projectId: data.projectId } : {}),
    ...(typeof data.name === "string" && data.name ? { name: data.name } : {}),
  };
}

/**
 * Redeploy an existing Vercel deployment using POST /v13/deployments with
 * `deploymentId`. Inherits original source, settings, and environment vars
 * from Vercel without re-uploading local files.
 */
export async function redeployDeployment(
  token: string,
  input: RedeployDeploymentInput,
): Promise<CreateDeploymentResult> {
  const payload: Record<string, unknown> = {
    deploymentId: input.deploymentId,
  };
  if (input.name) payload.name = input.name;
  if (input.projectId) payload.project = input.projectId;
  if (input.target) payload.target = input.target;

  const res = await fetchWithTimeout(input.fetchImpl ?? defaultFetch, buildUrl("/v13/deployments", input.teamId), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw await parseVercelError(res, "Vercel rejected the redeployment request.");
  }

  const data = (await res.json()) as {
    id?: string;
    url?: string;
    readyState?: string;
    projectId?: string;
    name?: string;
  };
  if (!data.id) {
    throw new VercelApiError("Vercel did not return a deployment ID.", res.status);
  }

  return {
    id: data.id,
    url: normalizeUrl(data.url),
    status: mapReadyState(data.readyState),
    ...(typeof data.projectId === "string" && data.projectId ? { projectId: data.projectId } : {}),
    ...(typeof data.name === "string" && data.name ? { name: data.name } : {}),
  };
}

/**
 * Fetch the current status and live URL of a Vercel deployment.
 */
export async function getDeployment(
  token: string,
  id: string,
  teamId?: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<GetDeploymentResult> {
  const res = await fetchWithTimeout(fetchImpl, buildUrl(`/v13/deployments/${encodeURIComponent(id)}`, teamId), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    throw await parseVercelError(res, "Could not fetch deployment status from Vercel.");
  }

  const data = (await res.json()) as {
    id?: string;
    readyState?: string;
    url?: string;
    alias?: string[];
    errorMessage?: string;
    projectId?: string;
    name?: string;
    deletedAt?: number | null;
  };

  const status = mapReadyState(data.readyState);
  // The shortest alias is the public production address. The longer ones can
  // sit behind Vercel's sign-in protection.
  const aliases = Array.isArray(data.alias) ? [...data.alias].sort((a, b) => a.length - b.length) : [];
  const preferredHost = status === "ready" && aliases.length > 0 ? aliases[0] : data.url;

  return {
    id: data.id ?? id,
    status,
    url: normalizeUrl(preferredHost),
    error: status === "error" ? (data.errorMessage ?? "Deployment failed on Vercel.") : null,
    ...(data.readyState === "CANCELED" || data.readyState === "CANCELLING"
      ? { readyState: data.readyState }
      : {}),
    ...(typeof data.projectId === "string" && data.projectId ? { projectId: data.projectId } : {}),
    ...(typeof data.name === "string" && data.name ? { name: data.name } : {}),
    ...(typeof data.deletedAt === "number" ? { deletedAt: data.deletedAt } : {}),
  };
}

/**
 * Fetch a Vercel project by stable ID (preferred) or name via GET /v9/projects/{idOrName}.
 * Returns null ONLY when Vercel explicitly responds 404 / project_not_found.
 * Auth (401/403), rate limit (429), 5xx, and network errors always throw.
 */
export async function getProject(
  token: string,
  idOrName: string,
  teamId?: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<VercelProjectInfo | null> {
  const res = await fetchWithTimeout(fetchImpl, buildUrl(`/v9/projects/${encodeURIComponent(idOrName)}`, teamId), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await parseVercelError(res, "Could not inspect the Vercel project.");
    if (err.code === "project_not_found") return null;
    throw err;
  }

  const data = (await res.json()) as { id?: string; name?: string; accountId?: string };
  if (!data.id || !data.name) {
    throw new VercelApiError("Vercel returned incomplete project details.", res.status);
  }
  return {
    id: data.id,
    name: data.name,
    accountId: typeof data.accountId === "string" ? data.accountId : null,
  };
}

/** The names (never the values) of the settings a Vercel project already has. */
export async function listEnvNames(
  token: string,
  projectId: string,
  teamId?: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<string[]> {
  const res = await fetchWithTimeout(fetchImpl, buildUrl(`/v10/projects/${encodeURIComponent(projectId)}/env`, teamId), {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await parseVercelError(res, "Could not read the Vercel project's settings.");
  const data = (await res.json()) as { envs?: { key?: string }[] };
  return (data.envs ?? []).map((item) => String(item.key ?? "")).filter(Boolean);
}

/**
 * List Vercel teams the authenticated user belongs to.
 */
export async function listTeams(token: string): Promise<VercelTeam[]> {
  const res = await fetch(buildUrl("/v2/teams"), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    throw await parseVercelError(res, "Could not fetch your Vercel teams.");
  }

  const data = (await res.json()) as {
    teams?: Array<{ id?: string; slug?: string; name?: string }>;
  };

  if (!Array.isArray(data.teams)) return [];
  return data.teams
    .filter((t): t is { id: string; slug: string; name: string } => Boolean(t.id && t.slug))
    .map((t) => ({ id: t.id, slug: t.slug, name: t.name || t.slug }));
}

/**
 * Check whether a live deployment URL is publicly reachable or gated by Vercel Deployment Protection.
 */
export async function checkUrlReachable(url: string, fetchImpl: FetchLike = defaultFetch): Promise<ReachabilityResult> {
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { method: "HEAD", redirect: "manual" }, 8_000);
    if (res.status === 401 || res.status === 403) {
      return { reachable: false, protectionDetected: true };
    }
    const location = res.headers.get("location") ?? "";
    if (res.status >= 300 && res.status < 400 && location.includes("vercel.com/")) {
      return { reachable: false, protectionDetected: true };
    }
    return { reachable: res.status >= 200 && res.status < 400, protectionDetected: false };
  } catch {
    return { reachable: false, protectionDetected: false };
  }
}

/**
 * Permanently deletes a Vercel project and its deployments via
 * DELETE /v9/projects/{idOrName}. Prefers stable project ID (`prj_...`).
 * Throws on any failure other than 404 (already absent).
 */
export async function deleteProject(
  token: string,
  idOrName: string,
  teamId?: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<DeleteProjectResult> {
  const res = await fetchWithTimeout(fetchImpl, buildUrl(`/v9/projects/${encodeURIComponent(idOrName)}`, teamId), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) {
    return { deleted: true, alreadyAbsent: true };
  }
  if (!res.ok) {
    const err = await parseVercelError(res, `Could not delete the Vercel project "${idOrName}".`);
    if (err.code === "project_not_found") {
      return { deleted: true, alreadyAbsent: true };
    }
    throw err;
  }
  return { deleted: true, alreadyAbsent: false };
}
