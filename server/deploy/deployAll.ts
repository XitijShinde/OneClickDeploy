import { randomBytes } from "node:crypto";
import type { DeployEvent, DeploySummary, DeployedService, Diagnosis, FriendlyStage, LogLine, Plan, Service } from "../../shared/plan.js";
import type { AiProvider } from "../analyzer/ai/index.js";
import { mapRenderStatus, sanitizeSensitiveText, type ComponentType, type NormalizedStatus, type Provider } from "../db/status.js";
import { pushProjectToGitHub, type GitHubOptions } from "./github.js";
import { diagnoseFailure } from "./logs/diagnose.js";
import { followRenderLogs, type LogFollower } from "./logs/render.js";
import { createLogSession } from "./logs/session.js";
import { deployToRender, renderBuildCommand, updateEnvAndRedeploy, type RenderOptions, type RenderStage } from "./render.js";
import { addressNote, renderNameFor } from "./siteName.js";
import { deployToVercel, type VercelDeployOptions } from "./vercelDeploy.js";

// The deploy order is forced by what each step needs from the one before it:
//   1. the backend goes up first, because only then does its URL exist
//   2. the frontend is built with that URL baked in
//   3. the backend is told the frontend's address, so CORS lets the real site in
// A part we can't deploy reports itself as skipped rather than going quiet.

/** Where the project already runs, when a deploy updates it instead of making a new one. */
export type UpdateTarget = {
  vercel?: { id: string; name: string };
  render?: { serviceId: string; repoName: string; branch: string; frontendUrl?: string };
};

export type DeployAllOptions = {
  projectDir: string;
  projectName: string;
  plan: Plan;
  github?: GitHubOptions;
  render?: RenderOptions;
  vercel?: VercelDeployOptions | null; // Null when no Vercel account is connected.
  envVars?: Record<string, string>; // Settings the user typed on the page.
  target?: UpdateTarget;
  siteName?: string; // The name the user picked for the links of a new project.
  provider?: AiProvider | null;
  cacheDir?: string; // Where AI diagnoses are cached by log hash.
  logPollMs?: number;
};

export type DeployAllResult = {
  status: "live" | "failed";
  services: DeployedService[];
  error?: { message: string; explanation?: string; logs: string[] };
};

export type OnEvent = (event: DeployEvent) => void;

export type ComponentUpdate = {
  provider: Provider;
  componentType: ComponentType;
  status?: NormalizedStatus;
  providerDeploymentId?: string | null;
  providerResourceId?: string | null;
  vercelProjectId?: string | null;
  teamId?: string | null;
  hostingAccountId?: string | null;
  providerAccountId?: string | null;
  liveUrl?: string | null;
  errorSummary?: string | null;
  completedAt?: string | null;
};

// The friendlier events added for beginners. All optional, so a caller that
// only wants the stage events can ignore them.
export type Reporter = {
  onLogs?: (lines: LogLine[]) => void;
  onStage?: (stage: FriendlyStage) => void;
  onDiagnosis?: (diagnosis: Diagnosis) => void;
  onSummary?: (summary: DeploySummary) => void;
  onComponentUpdate?: (update: ComponentUpdate) => void;
};

// Render's stages, in the words the website shows.
const STAGE_DETAIL: Record<RenderStage, string> = {
  building: "Installing and building your code",
  starting: "Starting the server",
  waking: "Waking the service up",
  live: "Live",
  failed: "Failed",
};

export function backendsOf(plan: Plan): Service[] {
  return plan.services.filter((service) => service.role === "backend" && service.platform === "render");
}

export function frontendsOf(plan: Plan): Service[] {
  return plan.services.filter((service) => service.role === "frontend" && service.platform === "vercel");
}

// These names are built into the browser code, so only they may go to a
// frontend that has a backend. Everything else stays on the server.
const PUBLIC_ENV = /^(VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_)/;

export function splitEnvVars(plan: Plan, envVars: Record<string, string> = {}) {
  const entries = Object.entries(envVars);
  const hasBackend = backendsOf(plan).length > 0;
  // A backend that builds its own website needs the public settings as well.
  const hasFrontend = frontendsOf(plan).length > 0;
  return {
    frontend: Object.fromEntries(entries.filter(([key]) => !hasBackend || PUBLIC_ENV.test(key))),
    backend: Object.fromEntries(entries.filter(([key]) => !hasFrontend || !PUBLIC_ENV.test(key))),
  };
}

/**
 * Everything the backend is started with: plain settings from render.yaml
 * first, then what the user typed (and generated secrets), which win.
 */
export function backendEnv(service: Service | undefined, plan: Plan, envVars: Record<string, string> = {}): Record<string, string> {
  const fixed = Object.fromEntries((service?.fixedEnv ?? []).map(({ key, value }) => [key, value]));
  return { ...fixed, ...splitEnvVars(plan, envVars).backend };
}

/** A random value for each render.yaml "generateValue" setting the user left blank. */
export function generatedValues(plan: Plan, typed: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(
    (plan.generatedEnvVars ?? []).filter((key) => !typed[key]).map((key) => [key, randomBytes(32).toString("hex")]),
  );
}

// Machine learning installs are big, so their builds get twice the time.
const HEAVY_TIMEOUT_MS = 20 * 60_000;

export function isHeavyBuild(plan: Plan): boolean {
  const profile = plan.aiProfile;
  return Boolean(profile && (profile.heavy.length > 0 || profile.kinds.includes("ml") || profile.kinds.includes("vision")));
}

/** What Render should be told to run, derived from the plan and nothing else. */
function renderRuntimeOf(service: Service): "node" | "python" | "docker" {
  if (service.runtime === "docker") return "docker";
  if (service.runtime === "python") return "python";
  return "node";
}

async function deployBackend(
  service: Service,
  options: DeployAllOptions,
  onEvent: OnEvent,
  reporter: Reporter,
  deferLive = false,
): Promise<{ deployed: DeployedService; failure?: DeployAllResult["error"] }> {
  const startedAt = Date.now();
  const target = options.target?.render;
  // An update keeps letting the live website in while the new code goes up.
  const envVars = {
    ...(target?.frontendUrl ? { FRONTEND_URL: target.frontendUrl } : {}),
    ...backendEnv(service, options.plan, options.envVars),
  };
  const backendSecrets = [
    ...Object.values(options.envVars ?? {}),
    options.render?.apiKey ?? process.env.RENDER_API_KEY ?? "",
    options.github?.token ?? process.env.GITHUB_TOKEN ?? "",
  ].filter(Boolean);
  const emit = (stage: DeployEvent["stage"], status: DeployEvent["status"], detail: string, url?: string) =>
    onEvent({
      role: "backend",
      platform: "render",
      stage,
      status,
      detail: sanitizeSensitiveText(detail, backendSecrets, 300),
      ...(url ? { url } : {}),
    });
  const logs = createLogSession({
    service: "backend",
    platform: "render",
    envValues: backendSecrets,
    onLogs: reporter.onLogs,
    onStage: reporter.onStage,
  });

  // 1. Copy the backend folder into a private repository, because Render can
  //    only deploy from Git.
  reporter.onComponentUpdate?.({ provider: "render", componentType: "backend", status: "queued" });
  logs.stage("code", "Getting your code ready");
  emit("pushing", "running", "Copying your backend into a private repository");
  const pickedName = options.siteName && renderNameFor(options.siteName, { frontend: frontendsOf(options.plan).length > 0, backend: true });
  const push = await pushProjectToGitHub(options.projectDir, service.rootDirectory, options.projectName, {
    ...options.github,
    // A generated Dockerfile only exists in the plan, so it is added here.
    extraFiles: service.dockerfile ? [{ path: service.dockerfilePath ?? "Dockerfile", content: service.dockerfile }] : [],
    ...(target ? { existingRepo: { name: target.repoName, branch: target.branch } } : {}),
  });
  emit("pushing", "done", `Copied ${push.fileCount} file(s)`);

  // 2. Create the Render service from that repository and watch it, while
  //    following its logs. rootDir is "" because only this folder was pushed.
  let follower: LogFollower | null = null;
  const result = await deployToRender(
    {
      // Render names must be unique in the account. Without a picked name, the
      // repo's random suffix lets the same project be deployed again.
      name: pickedName || `${options.projectName}-api-${push.repoName.split("-").at(-1)}`,
      repoUrl: push.repoUrl,
      branch: push.branch,
      rootDir: "",
      runtime: renderRuntimeOf(service),
      buildCommand: renderBuildCommand(service.installCommand, service.buildCommand),
      startCommand: service.startCommand,
      dockerfilePath: service.dockerfilePath,
      ...(service.healthCheckPath ? { healthCheckPath: service.healthCheckPath } : {}),
      envVars,
    },
    // "live" is reported below instead, because only here do we have the URL.
    (stage, detail) => {
      if (stage !== "live") {
        emit(stage, stage === "failed" ? "failed" : "running", STAGE_DETAIL[stage] ?? detail);
        if (stage === "building" || stage === "starting" || stage === "waking") {
          reporter.onComponentUpdate?.({
            provider: "render",
            componentType: "backend",
            status: mapRenderStatus(stage),
          });
        }
      }
    },
    {
      ...options.render,
      ...(target ? { existingServiceId: target.serviceId } : {}),
      timeoutMs: options.render?.timeoutMs ?? (isHeavyBuild(options.plan) ? HEAVY_TIMEOUT_MS : undefined),
      onServiceCreated: (serviceId) => {
        reporter.onComponentUpdate?.({
          provider: "render",
          componentType: "backend",
          status: "building",
          providerResourceId: serviceId,
        });
        // A little earlier than now, so the first lines aren't missed.
        follower = followRenderLogs(serviceId, new Date(Date.now() - 10_000), (raw) => logs.add(raw), {
          ...options.render,
          intervalMs: options.logPollMs,
        });
      },
      onDeployCreated: (deployId) => {
        reporter.onComponentUpdate?.({
          provider: "render",
          componentType: "backend",
          providerDeploymentId: deployId,
        });
      },
    },
  )
    .finally(async () => {
      await (follower as LogFollower | null)?.stop();
    })
    .catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));

  // Render refused before building, for example a bad key. The repository
  // exists by now, so it is still recorded for the cleanup command.
  if (result instanceof Error) {
    emit("failed", "failed", result.message.slice(0, 300));
    reporter.onComponentUpdate?.({
      provider: "render",
      componentType: "backend",
      status: "failed",
      errorSummary: result.message,
      completedAt: new Date().toISOString(),
    });
    return {
      deployed: { role: "backend", platform: "render", repoName: push.repoName },
      failure: { message: result.message.slice(0, 600), logs: [] },
    };
  }

  const deployed: DeployedService = {
    role: "backend",
    platform: "render",
    repoName: push.repoName,
    serviceId: result.serviceId,
    ...(result.url ? { url: result.url } : {}),
    ...(result.sharedService ? { sharedService: true } : {}),
  };

  if (result.status === "failed") {
    // The follower usually has the lines already; the recent-logs read is a backup.
    if (logs.texts().length === 0) logs.add((result.logs ?? []).map((text, index) => ({ id: `recent-${index}`, ts: "", text })));
    const diagnosis = await diagnoseFailure({
      service: "backend",
      lines: logs.texts(),
      plan: options.plan,
      projectDir: options.projectDir,
      rootDirectory: service.rootDirectory,
      provider: options.provider,
      cacheDir: options.cacheDir,
      extraSecrets: backendSecrets,
    });
    reporter.onDiagnosis?.(diagnosis);
    const terminalStatus =
      result.failureStatus === "canceled" || result.failureStatus === "deactivated"
        ? "cancelled"
        : "failed";
    reporter.onComponentUpdate?.({
      provider: "render",
      componentType: "backend",
      status: terminalStatus,
      providerResourceId: result.serviceId,
      ...(result.deployId ? { providerDeploymentId: result.deployId } : {}),
      errorSummary: diagnosis.headline,
      completedAt: new Date().toISOString(),
    });
    return {
      deployed,
      failure: { message: diagnosis.headline, explanation: diagnosis.whatHappened, logs: diagnosis.errorLines ?? [] },
    };
  }

  reporter.onComponentUpdate?.({
    provider: "render",
    componentType: "backend",
    status: deferLive ? "deploying" : "live",
    providerResourceId: result.serviceId,
    ...(result.deployId ? { providerDeploymentId: result.deployId } : {}),
    liveUrl: result.url ?? null,
    ...(deferLive ? {} : { completedAt: new Date().toISOString() }),
  });
  logs.stage("live", "Your app is live");
  emit("live", "done", result.url ? `Live at ${result.url}${addressNote(result.url, pickedName && `${pickedName}.onrender.com`)}` : "Live", result.url ?? undefined);
  reporter.onSummary?.(successSummary("backend", options.projectName, result.url, startedAt));
  return { deployed };
}

async function deployFrontend(
  service: Service,
  vercel: VercelDeployOptions,
  backendUrl: string | undefined,
  options: DeployAllOptions,
  onEvent: OnEvent,
  reporter: Reporter,
): Promise<{ deployed?: DeployedService; failure?: DeployAllResult["error"] }> {
  const startedAt = Date.now();
  const frontendSecrets = [...Object.values(options.envVars ?? {}), vercel.token];
  const emit = (stage: DeployEvent["stage"], status: DeployEvent["status"], detail: string, url?: string) =>
    onEvent({
      role: "frontend",
      platform: "vercel",
      stage,
      status,
      detail: sanitizeSensitiveText(detail, frontendSecrets, 300),
      ...(url ? { url } : {}),
    });
  const logs = createLogSession({
    service: "frontend",
    platform: "vercel",
    envValues: frontendSecrets,
    onLogs: reporter.onLogs,
    onStage: reporter.onStage,
  });

  reporter.onComponentUpdate?.({ provider: "vercel", componentType: "frontend", status: "queued" });
  emit("pushing", "running", "Uploading your website to Vercel");
  logs.stage("code", "Getting your code ready");

  // The backend's address has to be set before the build, which bakes it in.
  const env = splitEnvVars(options.plan, options.envVars).frontend;
  if (backendUrl && service.apiUrlEnvVar) env[service.apiUrlEnvVar] = backendUrl;

  const result = await deployToVercel(
    { projectDir: options.projectDir, projectName: options.projectName, service, env },
    {
      ...vercel,
      existingProject: options.target?.vercel,
      siteName: options.siteName,
      onDeploymentCreated: (deploymentId, projectName, projectId) => {
        reporter.onComponentUpdate?.({
          provider: "vercel",
          componentType: "frontend",
          status: "building",
          providerDeploymentId: deploymentId,
          providerResourceId: projectName,
          ...(projectId ? { vercelProjectId: projectId } : {}),
          ...(vercel.teamId ? { teamId: vercel.teamId } : {}),
          ...(vercel.hostingAccountId ? { hostingAccountId: vercel.hostingAccountId } : {}),
          ...(vercel.providerAccountId ? { providerAccountId: vercel.providerAccountId } : {}),
        });
      },
    },
    {
      onUploaded: () => {
        emit("building", "running", "Installing and building your website");
        reporter.onComponentUpdate?.({ provider: "vercel", componentType: "frontend", status: "building" });
      },
      onLines: (raw) => logs.add(raw),
    },
  );

  const deployed: DeployedService = {
    role: "frontend",
    platform: "vercel",
    ...(result.url ? { url: result.url } : {}),
    // Only recorded for our own account, which is all cleanup may delete.
    ...(vercel.ownedByServer ? { serviceId: result.projectName } : {}),
  };

  if (result.status === "failed") {
    if (result.error) logs.add([{ id: "vercel-error", ts: "", text: result.error, level: "error" }]);
    const diagnosis = await diagnoseFailure({
      service: "frontend",
      lines: logs.texts(),
      plan: options.plan,
      projectDir: options.projectDir,
      rootDirectory: service.rootDirectory,
      provider: options.provider,
      cacheDir: options.cacheDir,
      extraSecrets: frontendSecrets,
    });
    reporter.onDiagnosis?.(diagnosis);
    emit("failed", "failed", "The website didn't build");
    reporter.onComponentUpdate?.({
      provider: "vercel",
      componentType: "frontend",
      status: "failed",
      providerResourceId: result.projectName,
      ...(result.projectId ? { vercelProjectId: result.projectId } : {}),
      ...(vercel.teamId ? { teamId: vercel.teamId } : {}),
      ...(vercel.hostingAccountId ? { hostingAccountId: vercel.hostingAccountId } : {}),
      ...(vercel.providerAccountId ? { providerAccountId: vercel.providerAccountId } : {}),
      ...(result.deploymentId ? { providerDeploymentId: result.deploymentId } : {}),
      errorSummary: diagnosis.headline,
      completedAt: new Date().toISOString(),
    });
    return {
      deployed,
      failure: { message: diagnosis.headline, explanation: diagnosis.whatHappened, logs: diagnosis.errorLines ?? [] },
    };
  }

  reporter.onComponentUpdate?.({
    provider: "vercel",
    componentType: "frontend",
    status: "live",
    providerResourceId: result.projectName,
    ...(result.projectId ? { vercelProjectId: result.projectId } : {}),
    ...(vercel.teamId ? { teamId: vercel.teamId } : {}),
    ...(vercel.hostingAccountId ? { hostingAccountId: vercel.hostingAccountId } : {}),
    ...(vercel.providerAccountId ? { providerAccountId: vercel.providerAccountId } : {}),
    ...(result.deploymentId ? { providerDeploymentId: result.deploymentId } : {}),
    liveUrl: result.url ?? null,
    completedAt: new Date().toISOString(),
  });
  logs.stage("live", "Your app is live");
  emit(
    "live",
    "done",
    result.protectionDetected
      ? "Live, but Vercel asks visitors to sign in. Turn off Deployment Protection in the project's settings."
      : `Live at ${result.url}${addressNote(result.url, options.siteName && `${options.siteName}.vercel.app`)}`,
    result.url ?? undefined,
  );
  reporter.onSummary?.(successSummary("frontend", options.projectName, result.url, startedAt));
  return { deployed };
}

// Step 3: the backend only learns the website's address once it exists. It
// restarts so its CORS rule can let the website call it.
async function allowFrontend(
  serviceId: string,
  frontendUrl: string,
  backendUrl: string | undefined,
  options: DeployAllOptions,
  onEvent: OnEvent,
): Promise<DeployAllResult["error"] | undefined> {
  const emit = (stage: DeployEvent["stage"], status: DeployEvent["status"], detail: string) =>
    onEvent({ role: "backend", platform: "render", stage, status, detail, ...(backendUrl ? { url: backendUrl } : {}) });
  const failed = {
    message: `Your website is live, but the backend didn't restart. Set FRONTEND_URL to ${frontendUrl} on Render and deploy it again.`,
    explanation: `Set FRONTEND_URL to ${frontendUrl} on the backend in Render, then deploy it again.`,
    logs: [],
  };

  emit("starting", "running", "Telling your backend your website's address");
  try {
    // Render replaces the whole list, so the typed settings are sent again.
    const envVars = { ...backendEnv(backendsOf(options.plan)[0], options.plan, options.envVars), FRONTEND_URL: frontendUrl };
    const result = await updateEnvAndRedeploy(serviceId, envVars, () => {}, options.render);
    if (result.status === "failed") {
      emit("failed", "failed", failed.message);
      return failed;
    }
  } catch {
    emit("failed", "failed", failed.message);
    return failed;
  }
  emit("live", "done", "Your backend now accepts requests from your website");
  return undefined;
}

function successSummary(role: "backend" | "frontend", projectName: string, url: string | null, startedAt: number): DeploySummary {
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const took = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
  return {
    service: role,
    platform: role === "backend" ? "render" : "vercel",
    message: `The ${projectName} ${role === "backend" ? "backend is running on Render" : "website is running on Vercel"}${url ? ` at ${url}` : ""}. It took ${took}.`.slice(0, 300),
    ...(url ? { url } : {}),
    seconds,
  };
}

/**
 * Deploys everything in the plan that we can deploy today, in the order the
 * plan needs, and reports every step as it happens.
 */
export async function deployAll(input: DeployAllOptions, onEvent: OnEvent, reporter: Reporter = {}): Promise<DeployAllResult> {
  // Generated once, so the CORS restart keeps the same values. They travel
  // with the typed settings, which also hides them in the logs.
  const options = { ...input, envVars: { ...generatedValues(input.plan, input.envVars), ...input.envVars } };
  const services: DeployedService[] = [];
  const backends = backendsOf(options.plan);
  const frontends = frontendsOf(options.plan);
  const skip = (role: DeployEvent["role"], platform: DeployEvent["platform"], detail: string) =>
    onEvent({ role, platform, stage: "skipped", status: "skipped", detail: detail.slice(0, 300) });
  const failedStep = (role: "backend" | "frontend", error: unknown) => {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 600);
    const platform = role === "backend" ? "render" : "vercel";
    onEvent({ role, platform, stage: "failed", status: "failed", detail: message.slice(0, 300) });
    reporter.onComponentUpdate?.({
      provider: platform,
      componentType: role,
      status: "failed",
      errorSummary: message,
      completedAt: new Date().toISOString(),
    });
    return { status: "failed" as const, services, error: { message, logs: [] } };
  };

  if (backends.length === 0 && (frontends.length === 0 || !options.vercel)) {
    if (frontends.length > 0) skip("frontend", "vercel", "Connect your Vercel account to deploy this website.");
    return { status: "failed", services, error: { message: "There is nothing we can deploy yet for this project.", logs: [] } };
  }

  // Step 1: the backend.
  const willWaitForCors = backends.length > 0 && frontends.length > 0 && Boolean(options.vercel);
  for (const service of backends) {
    try {
      const { deployed, failure } = await deployBackend(service, options, onEvent, reporter, willWaitForCors);
      services.push(deployed);
      if (failure) return { status: "failed", services, error: failure };
    } catch (error) {
      return failedStep("backend", error);
    }
  }
  const backend = services.find((service) => service.role === "backend");
  const finalizeDeferredBackendLive = () => {
    if (willWaitForCors && backend?.serviceId) {
      reporter.onComponentUpdate?.({
        provider: "render",
        componentType: "backend",
        status: "live",
        providerResourceId: backend.serviceId,
        liveUrl: backend.url ?? null,
        completedAt: new Date().toISOString(),
      });
    }
  };

  // Step 2: the frontend, built with the backend's address.
  for (const service of frontends) {
    if (!options.vercel) {
      skip(
        "frontend",
        "vercel",
        backend?.url
          ? `Connect your Vercel account to deploy the website. If you host it yourself, set ${service.apiUrlEnvVar ?? "your API URL variable"} to ${backend.url}.`
          : "Connect your Vercel account to deploy the website.",
      );
      continue;
    }
    try {
      const { deployed, failure } = await deployFrontend(service, options.vercel, backend?.url, options, onEvent, reporter);
      if (deployed) services.push(deployed);
      if (failure) {
        finalizeDeferredBackendLive();
        return { status: "failed", services, error: failure };
      }
    } catch (error) {
      finalizeDeferredBackendLive();
      return failedStep("frontend", error);
    }
  }

  // Step 3: let the website call the backend.
  const frontendUrl = services.find((service) => service.role === "frontend")?.url;
  // An updated website keeps its address, so the backend already knows it.
  if (backend?.serviceId && frontendUrl && frontendUrl !== options.target?.render?.frontendUrl) {
    const failure = await allowFrontend(backend.serviceId, frontendUrl, backend.url, options, onEvent);
    if (failure) {
      reporter.onComponentUpdate?.({
        provider: "render",
        componentType: "backend",
        status: "failed",
        providerResourceId: backend.serviceId,
        errorSummary: failure.message,
        completedAt: new Date().toISOString(),
      });
      return { status: "failed", services, error: failure };
    }
    finalizeDeferredBackendLive();
  } else {
    finalizeDeferredBackendLive();
  }

  if (options.plan.services.some((service) => service.role === "database") && !options.envVars?.DATABASE_URL) {
    skip("database", "neon", "Creating the database on Neon isn't wired up yet. Type DATABASE_URL in the settings before you deploy.");
  }

  return { status: services.some((service) => service.url) ? "live" : "failed", services };
}
