import { isAllowedCommand } from "../analyzer/commands.js";
import type { FetchLike } from "./github.js";

// Render runs the backend as a service that stays up. It can only deploy from a
// Git repository, which github.ts has already created, so this file's job is to
// create the service, watch the deploy, and report what happened in words a
// beginner can act on.
const API_BASE = "https://api.render.com/v1";

export type RenderOptions = {
  apiKey?: string;
  ownerId?: string;
  region?: string;
  fallbackServiceId?: string;
  existingServiceId?: string; // Update this service, so its URL stays the same.
  fetchImpl?: FetchLike;
  pollMs?: number;
  timeoutMs?: number;
  wakeTimeoutMs?: number;
  // Called as soon as the service exists, so its logs can be followed.
  onServiceCreated?: (serviceId: string) => void;
  // Called as soon as Render reports the deploy ID for persistence tracking.
  onDeployCreated?: (deployId: string) => void;
};

export type RenderRuntime = "node" | "python" | "docker";

export type DeployRequest = {
  name: string;
  repoUrl: string;
  branch: string;
  rootDir: string; // "" means the repository root.
  runtime: RenderRuntime;
  buildCommand: string | null;
  startCommand: string | null;
  dockerfilePath?: string;
  healthCheckPath?: string; // From render.yaml: Render checks it before going live.
  envVars: Record<string, string>;
};

export type RenderStage = "building" | "starting" | "waking" | "live" | "failed";
export type OnStage = (stage: RenderStage, detail: string) => void;

export type RenderResult = {
  serviceId: string;
  deployId?: string;
  url: string | null;
  status: "live" | "failed";
  sharedService: boolean;
  note?: string;
  logs?: string[];
  failureStatus?: string;
};

export type Settings = {
  apiKey: string;
  ownerId: string;
  region: string;
  fallbackServiceId: string;
  fetchImpl: FetchLike;
  pollMs: number;
  timeoutMs: number;
  wakeTimeoutMs: number;
};

export type ApiResponse = { status: number; ok: boolean; body: any };

// Render's deploy statuses, grouped into the four we show the user.
const BUILDING = new Set(["created", "queued", "build_in_progress"]);
const STARTING = new Set(["pre_deploy_in_progress", "update_in_progress"]);
const FAILED = new Set(["build_failed", "update_failed", "pre_deploy_failed", "canceled", "deactivated"]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function settings(options: RenderOptions): Settings {
  const apiKey = options.apiKey ?? process.env.RENDER_API_KEY ?? "";
  const ownerId = options.ownerId ?? process.env.RENDER_OWNER_ID ?? "";
  if (!apiKey) throw new Error("RENDER_API_KEY isn't set, so we can't create the backend service. Add it to .env.");
  if (!ownerId) throw new Error("RENDER_OWNER_ID isn't set, so Render doesn't know which account to use. Add it to .env.");

  return {
    apiKey,
    ownerId,
    region: options.region ?? process.env.RENDER_REGION ?? "oregon",
    fallbackServiceId: options.fallbackServiceId ?? process.env.RENDER_FALLBACK_SERVICE_ID ?? "",
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
    pollMs: options.pollMs ?? 5_000,
    timeoutMs: options.timeoutMs ?? 10 * 60_000,
    wakeTimeoutMs: options.wakeTimeoutMs ?? 90_000,
  };
}

// No message here ever includes the API key.
function fail(result: ApiResponse, action: string): never {
  const detail = String(result.body?.message ?? result.body?.error ?? "").slice(0, 200);
  const said = detail ? ` Render said: ${detail}` : "";

  if (result.status === 401) throw new Error("Render rejected the API key. Check RENDER_API_KEY in .env.");
  if (result.status === 403) throw new Error(`Render refused permission while ${action}.${said}`);
  if (result.status === 404) throw new Error(`Render couldn't find what we asked for while ${action}. Check RENDER_OWNER_ID in .env.`);
  if (result.status === 429) throw new Error(`Render's rate limit was reached while ${action}. Wait a minute and try again.`);
  throw new Error(`Render returned ${result.status} while ${action}.${said}`);
}

export async function request(s: Settings, route: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResponse> {
  const method = init.method ?? "GET";
  // A read is safe to repeat, so a dropped connection while polling is retried
  // instead of ending a deploy that Render is still building. Anything that
  // changes something is sent once, so it can never happen twice.
  const attempts = method === "GET" ? 3 : 1;
  let response: Response | null = null;
  for (let attempt = 1; attempt <= attempts && !response; attempt++) {
    try {
      response = await s.fetchImpl(`${API_BASE}${route}`, {
        method,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${s.apiKey}`,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
    } catch {
      if (attempt < attempts) await sleep(Math.min(s.pollMs, 2_000) * attempt);
    }
  }
  if (!response) throw new Error("We couldn't reach Render. Check your internet connection and try again.");

  const text = await response.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, ok: response.ok, body };
}

// Render service names allow letters, numbers and hyphens.
export function serviceName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  return slug || "service";
}

/**
 * Render has one build command where our plan has an install step and a build
 * step. Each part is checked against the allowlist on its own, so joining them
 * can't smuggle in a command we never approved.
 */
export function renderBuildCommand(installCommand: string | null, buildCommand: string | null): string | null {
  const parts = [installCommand, buildCommand].filter((part): part is string => Boolean(part));
  for (const part of parts) {
    if (!isAllowedCommand(part)) throw new Error(`The command "${part.slice(0, 80)}" isn't one we allow, so we won't send it to Render.`);
  }
  return parts.length > 0 ? parts.join(" && ") : null;
}

function envVarList(envVars: Record<string, string>): { key: string; value: string }[] {
  return Object.entries(envVars)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .map(([key, value]) => ({ key, value: String(value).slice(0, 4_000) }));
}

function serviceBody(s: Settings, request: DeployRequest) {
  const build = renderBuildCommand(null, request.buildCommand);
  if (request.startCommand && !isAllowedCommand(request.startCommand)) {
    throw new Error(`The start command "${request.startCommand.slice(0, 80)}" isn't one we allow, so we won't send it to Render.`);
  }

  // Docker builds take the Dockerfile; everything else takes commands.
  const envSpecificDetails =
    request.runtime === "docker"
      ? { dockerfilePath: request.dockerfilePath ?? "Dockerfile", dockerContext: "." }
      : { buildCommand: build ?? "", startCommand: request.startCommand ?? "" };

  return {
    type: "web_service",
    name: serviceName(request.name),
    ownerId: s.ownerId,
    repo: request.repoUrl,
    branch: request.branch,
    rootDir: request.rootDir,
    autoDeploy: "no",
    envVars: envVarList(request.envVars),
    serviceDetails: {
      runtime: request.runtime,
      plan: "free",
      region: s.region,
      envSpecificDetails,
      ...(request.healthCheckPath && /^\/[\w\-./]{0,100}$/.test(request.healthCheckPath) ? { healthCheckPath: request.healthCheckPath } : {}),
    },
  };
}

// Render refuses free services on some accounts. That is the one failure the
// shared fallback service exists for.
function freePlanRefused(result: ApiResponse): boolean {
  if (result.status !== 400 && result.status !== 402 && result.status !== 409) return false;
  return /free|plan|payment|billing|quota/i.test(String(result.body?.message ?? result.body?.error ?? ""));
}

export async function fetchRecentLogs(serviceId: string, options: RenderOptions = {}, limit = 150): Promise<string[]> {
  const s = settings(options);
  const query = `?ownerId=${encodeURIComponent(s.ownerId)}&resource=${encodeURIComponent(serviceId)}&limit=${Math.min(limit, 200)}`;
  const result = await request(s, `/logs${query}`);
  if (!result.ok) return [];

  // Render returns the newest first by default; logs read oldest first.
  const rows: any[] = Array.isArray(result.body?.logs) ? [...result.body.logs] : [];
  rows.sort((a, b) => String(a?.timestamp ?? "").localeCompare(String(b?.timestamp ?? "")));
  return rows
    .map((row) => String(row?.message ?? "").replace(/\s+$/, ""))
    .filter(Boolean)
    .slice(-limit);
}

async function latestDeploy(s: Settings, serviceId: string, deployId?: string): Promise<{ id: string; status: string } | null> {
  if (deployId) {
    const result = await request(s, `/services/${encodeURIComponent(serviceId)}/deploys/${encodeURIComponent(deployId)}`);
    if (!result.ok) fail(result, "checking the deploy");
    return { id: deployId, status: String(result.body?.status ?? "") };
  }
  const result = await request(s, `/services/${encodeURIComponent(serviceId)}/deploys?limit=1`);
  if (!result.ok) fail(result, "checking the deploy");
  const first = Array.isArray(result.body) ? result.body[0]?.deploy : null;
  return first ? { id: String(first.id ?? ""), status: String(first.status ?? "") } : null;
}

async function serviceUrl(s: Settings, serviceId: string): Promise<string | null> {
  const result = await request(s, `/services/${encodeURIComponent(serviceId)}`);
  if (!result.ok) return null;
  const url = result.body?.serviceDetails?.url ?? result.body?.service?.serviceDetails?.url;
  return typeof url === "string" && url ? url : null;
}

/**
 * Watches one deploy until it is live or has failed. Reports each stage as it
 * changes, so the website can show progress instead of a spinner.
 */
async function watchDeploy(
  s: Settings,
  serviceId: string,
  onStage: OnStage,
  alreadyReported: RenderStage | null = null,
  onDeployCreated?: (deployId: string) => void,
  // Known when we started the deploy ourselves. Without it, the previous
  // version's "live" could be mistaken for the new one's.
  deployId?: string,
): Promise<{ status: "live" | "failed"; deployId?: string; failureStatus?: string }> {
  const deadline = Date.now() + s.timeoutMs;
  // The caller has usually announced "building" already, so don't repeat it.
  let reported: RenderStage | null = alreadyReported;
  let seenDeployId: string | undefined;

  while (Date.now() < deadline) {
    const deploy = await latestDeploy(s, serviceId, deployId);
    const status = deploy?.status ?? "";
    if (deploy?.id && !seenDeployId) {
      seenDeployId = deploy.id;
      onDeployCreated?.(deploy.id);
    }

    if (status === "live") {
      return { status: "live", deployId: seenDeployId };
    }
    if (FAILED.has(status)) {
      return { status: "failed", deployId: seenDeployId, failureStatus: status };
    }

    const stage: RenderStage = STARTING.has(status) ? "starting" : "building";
    if (stage !== reported) {
      reported = stage;
      onStage(stage, stage === "building" ? "Render is installing and building the code." : "The build is done. Starting the server.");
    }

    await sleep(s.pollMs);
  }

  return { status: "failed", deployId: seenDeployId, failureStatus: "timed_out" };
}

/**
 * Asks the deployed site for a reply. A free Render service sleeps when idle,
 * so the first request after a pause can take the better part of a minute.
 */
// Returns null when the check is switched off (wakeTimeoutMs of 0).
export async function waitForSite(url: string, options: RenderOptions = {}, onStage?: OnStage): Promise<boolean | null> {
  const s = settings(options);
  if (s.wakeTimeoutMs <= 0) return null;
  const deadline = Date.now() + s.wakeTimeoutMs;
  let told = false;

  while (Date.now() < deadline) {
    try {
      const response = await s.fetchImpl(url, { method: "GET" });
      if (response.status < 500) return true;
    } catch {
      // Not answering yet.
    }

    if (!told) {
      told = true;
      onStage?.("waking", "The service is starting up. A free backend can take up to a minute to answer.");
    }
    await sleep(Math.min(s.pollMs, 5_000));
  }

  return false;
}

async function replaceEnvVars(s: Settings, serviceId: string, envVars: Record<string, string>): Promise<void> {
  const result = await request(s, `/services/${encodeURIComponent(serviceId)}/env-vars`, {
    method: "PUT",
    body: envVarList(envVars),
  });
  if (!result.ok) fail(result, "setting the environment variables");
}

async function triggerDeploy(s: Settings, serviceId: string): Promise<string | undefined> {
  const result = await request(s, `/services/${encodeURIComponent(serviceId)}/deploys`, { method: "POST", body: { clearCache: "do_not_clear" } });
  if (!result.ok) fail(result, "starting the deploy");
  return typeof result.body?.id === "string" && result.body.id ? result.body.id : undefined;
}

export type ExistingService = { repoName: string; repoOwner: string; branch: string; runtime: string; envVars: Record<string, string> };

/** What a service is set to now, so an update can keep it. Null when it was deleted. */
export async function readService(serviceId: string, options: RenderOptions = {}): Promise<ExistingService | null> {
  const s = settings(options);
  const route = `/services/${encodeURIComponent(serviceId)}`;
  const result = await request(s, route);
  if (result.status === 404) return null;
  if (!result.ok) fail(result, "reading the backend's settings");
  const service = result.body?.service ?? result.body;
  const [repoOwner = "", repoName = ""] = new URL(String(service?.repo || "https://github.com")).pathname.slice(1).replace(/\.git$/, "").split("/");

  // Any failure here must stop the update: saving a partial list would delete
  // the settings we didn't see.
  const envVars: Record<string, string> = {};
  for (let cursor = ""; ; ) {
    const page = await request(s, `${route}/env-vars?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!page.ok || !Array.isArray(page.body)) fail(page, "reading the backend's settings");
    for (const row of page.body) envVars[String(row.envVar.key)] = String(row.envVar.value ?? "");
    cursor = page.body.length === 100 ? String(page.body.at(-1).cursor ?? "") : "";
    if (!cursor) break;
  }

  return {
    repoOwner,
    repoName,
    branch: String(service?.branch ?? "main"),
    runtime: String(service?.serviceDetails?.runtime ?? service?.serviceDetails?.env ?? ""),
    envVars,
  };
}

// Points a service that already exists at the new code and settings: either the
// project's own service, or the shared demo one when Render refuses a new one.
async function reuseService(s: Settings, serviceId: string, request_: DeployRequest, onStage: OnStage, detail: string): Promise<string | undefined> {
  const body = serviceBody(s, request_);
  const result = await request(s, `/services/${encodeURIComponent(serviceId)}`, {
    method: "PATCH",
    body: {
      repo: body.repo,
      branch: body.branch,
      rootDir: body.rootDir,
      autoDeploy: "no",
      serviceDetails: {
        envSpecificDetails: body.serviceDetails.envSpecificDetails,
        ...(body.serviceDetails.healthCheckPath ? { healthCheckPath: body.serviceDetails.healthCheckPath } : {}),
      },
    },
  });
  if (!result.ok) fail(result, "updating the backend service");

  await replaceEnvVars(s, serviceId, request_.envVars);
  onStage("building", detail);
  return triggerDeploy(s, serviceId);
}

function serviceNamed(found: ApiResponse, name: string): any {
  const rows: any[] = Array.isArray(found.body) ? found.body : [];
  return rows.map((row) => row?.service).find((service) => service?.name === name);
}

/** The id of the service with this exact name, or null when there is none. */
export async function findServiceByName(name: string, options: RenderOptions = {}): Promise<string | null> {
  const found = await request(settings(options), `/services?name=${encodeURIComponent(name)}&limit=20`);
  if (!found.ok) fail(found, "checking the name");
  return serviceNamed(found, name)?.id ?? null;
}

/**
 * Sends the create request. If the connection drops, Render may or may not
 * have made the service, so we look it up by its unique name first and only
 * ask again when it isn't there. That way a blip never makes two services.
 */
async function createService(s: Settings, body: ReturnType<typeof serviceBody>): Promise<ApiResponse> {
  try {
    return await request(s, "/services", { method: "POST", body });
  } catch (error) {
    await sleep(Math.min(s.pollMs, 2_000));
    const found = await request(s, `/services?name=${encodeURIComponent(body.name)}&limit=20`);
    if (!found.ok) throw error;
    const existing = serviceNamed(found, body.name);
    // People pick these names, so the repository proves the service is ours.
    if (existing?.id && existing.repo === body.repo) return { status: 201, ok: true, body: { service: existing } };
    return request(s, "/services", { method: "POST", body });
  }
}

/** Creates (or updates) a Render web service from a Git repository and waits for it to go live. */
export async function deployToRender(
  deployRequest: DeployRequest,
  onStage: OnStage = () => {},
  options: RenderOptions = {},
): Promise<RenderResult> {
  const s = settings(options);
  const body = serviceBody(s, deployRequest);

  let serviceId: string;
  let sharedService = false;
  let note: string | undefined;
  let deployId: string | undefined;

  const existingId = options.existingServiceId;
  const created = existingId ? null : await createService(s, body);

  if (!created) {
    serviceId = existingId!;
    deployId = await reuseService(s, serviceId, deployRequest, onStage, "Render is installing and building the new code.");
  } else if (created.ok) {
    serviceId = String(created.body?.service?.id ?? "");
    if (!serviceId) throw new Error("Render created the service but didn't tell us its id.");
    onStage("building", "Render is installing and building the code.");
  } else if (freePlanRefused(created) && s.fallbackServiceId) {
    serviceId = s.fallbackServiceId;
    deployId = await reuseService(s, serviceId, deployRequest, onStage, "Reusing the shared demo service, because Render wouldn't create a new one.");
    sharedService = true;
    note = "Using shared demo service";
  } else if (freePlanRefused(created)) {
    fail(created, "creating the service. Render wouldn't allow a free service, and RENDER_FALLBACK_SERVICE_ID isn't set");
  } else {
    fail(created, "creating the service");
  }

  options.onServiceCreated?.(serviceId);
  const watched = await watchDeploy(s, serviceId, onStage, "building", options.onDeployCreated, deployId);

  if (watched.status === "failed") {
    const logs = await fetchRecentLogs(serviceId, options);
    const minutes = Math.round(s.timeoutMs / 60_000);
    onStage("failed", watched.failureStatus === "timed_out" ? `The deploy didn't finish in ${minutes} minutes.` : "The deploy failed.");
    return { serviceId, deployId: watched.deployId, url: null, status: "failed", sharedService, note, logs, failureStatus: watched.failureStatus };
  }

  // Render calling it live isn't enough: the app has to answer. A site that
  // only returns server errors, or nothing at all, counts as a failed deploy.
  const url = await serviceUrl(s, serviceId);
  if (url && (await waitForSite(url, options, onStage)) === false) {
    const logs = await fetchRecentLogs(serviceId, options);
    const seconds = Math.round(s.wakeTimeoutMs / 1000);
    onStage("failed", `Render started the backend, but it didn't answer within ${seconds} seconds.`);
    return { serviceId, deployId: watched.deployId, url, status: "failed", sharedService, note, logs, failureStatus: "not_answering" };
  }
  onStage("live", url ? `The backend is live at ${url}` : "The backend is live.");

  return { serviceId, deployId: watched.deployId, url, status: "live", sharedService, note };
}

/** Sets environment variables on an existing service and deploys it again. */
export async function updateEnvAndRedeploy(
  serviceId: string,
  envVars: Record<string, string>,
  onStage: OnStage = () => {},
  options: RenderOptions = {},
): Promise<RenderResult> {
  const s = settings(options);

  await replaceEnvVars(s, serviceId, envVars);
  onStage("building", "Updating the backend with the new settings.");
  const deployId = await triggerDeploy(s, serviceId);

  const watched = await watchDeploy(s, serviceId, onStage, "building", undefined, deployId);
  const url = await serviceUrl(s, serviceId);

  if (watched.status === "failed") {
    const logs = await fetchRecentLogs(serviceId, options);
    onStage("failed", "The backend didn't restart with the new settings.");
    return { serviceId, url, status: "failed", sharedService: false, logs, failureStatus: watched.failureStatus };
  }

  onStage("live", "The backend restarted with the new settings.");
  return { serviceId, url, status: "live", sharedService: false };
}

/** Deletes a service. Refuses to delete the shared fallback service. */
export async function deleteService(serviceId: string, options: RenderOptions = {}): Promise<void> {
  const s = settings(options);
  if (serviceId && serviceId === s.fallbackServiceId) {
    throw new Error("That is the shared demo service, so it is never deleted.");
  }
  if (!/^srv-[A-Za-z0-9]+$/.test(serviceId)) {
    throw new Error(`"${serviceId}" isn't a Render service id, so we won't send it.`);
  }

  const result = await request(s, `/services/${encodeURIComponent(serviceId)}`, { method: "DELETE" });
  if (!result.ok && result.status !== 404) fail(result, `deleting ${serviceId}`);
}

/** Every service we created, so a test run can be cleaned up. */
export async function listServices(options: RenderOptions = {}): Promise<{ id: string; name: string; createdAt: string }[]> {
  const s = settings(options);
  const result = await request(s, "/services?limit=100");
  if (!result.ok) fail(result, "listing the services");

  const rows: any[] = Array.isArray(result.body) ? result.body : [];
  return rows
    .map((row) => row?.service)
    .filter(Boolean)
    .map((service) => ({ id: String(service.id ?? ""), name: String(service.name ?? ""), createdAt: String(service.createdAt ?? "") }));
}
