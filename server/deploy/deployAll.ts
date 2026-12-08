import type { DeployEvent, DeploySummary, DeployedService, Diagnosis, FriendlyStage, LogLine, Plan, Service } from "../../shared/plan.js";
import type { AiProvider } from "../analyzer/ai/index.js";
import { pushProjectToGitHub, type GitHubOptions } from "./github.js";
import { diagnoseFailure } from "./logs/diagnose.js";
import { followRenderLogs, type LogFollower } from "./logs/render.js";
import { createLogSession } from "./logs/session.js";
import { deployToRender, renderBuildCommand, type RenderOptions, type RenderStage } from "./render.js";

// The deploy order is forced by what each step needs from the one before it:
//   1. the backend goes up first, because only then does its URL exist
//   2. the frontend is built with that URL baked in
//   3. the backend is told the frontend's address, so CORS lets the real site in
// Steps 2 and 3 need a Vercel adapter, which isn't built yet, so they report
// themselves as skipped rather than silently doing nothing.

export type DeployAllOptions = {
  projectDir: string;
  projectName: string;
  plan: Plan;
  github?: GitHubOptions;
  render?: RenderOptions;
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

// The friendlier events added for beginners. All optional, so a caller that
// only wants the stage events can ignore them.
export type Reporter = {
  onLogs?: (lines: LogLine[]) => void;
  onStage?: (stage: FriendlyStage) => void;
  onDiagnosis?: (diagnosis: Diagnosis) => void;
  onSummary?: (summary: DeploySummary) => void;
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
): Promise<{ deployed: DeployedService; failure?: DeployAllResult["error"] }> {
  const startedAt = Date.now();
  const envVars: Record<string, string> = {};
  const emit = (stage: DeployEvent["stage"], status: DeployEvent["status"], detail: string, url?: string) =>
    onEvent({ role: "backend", platform: "render", stage, status, detail, ...(url ? { url } : {}) });
  const logs = createLogSession({
    service: "backend",
    platform: "render",
    envValues: Object.values(envVars),
    onLogs: reporter.onLogs,
    onStage: reporter.onStage,
  });

  // 1. Copy the backend folder into a private repository, because Render can
  //    only deploy from Git.
  logs.stage("code", "Getting your code ready");
  emit("pushing", "running", "Copying your backend into a private repository");
  const push = await pushProjectToGitHub(options.projectDir, service.rootDirectory, options.projectName, {
    ...options.github,
    // A generated Dockerfile only exists in the plan, so it is added here.
    extraFiles: service.dockerfile ? [{ path: service.dockerfilePath ?? "Dockerfile", content: service.dockerfile }] : [],
  });
  emit("pushing", "done", `Copied ${push.fileCount} file(s)`);

  // 2. Create the Render service from that repository and watch it, while
  //    following its logs. rootDir is "" because only this folder was pushed.
  let follower: LogFollower | null = null;
  const result = await deployToRender(
    {
      // Render names must be unique in the account, so the same project can be
      // deployed again. The repo's random suffix makes it so.
      name: `${options.projectName}-api-${push.repoName.split("-").at(-1)}`,
      repoUrl: push.repoUrl,
      branch: push.branch,
      rootDir: "",
      runtime: renderRuntimeOf(service),
      buildCommand: renderBuildCommand(service.installCommand, service.buildCommand),
      startCommand: service.startCommand,
      dockerfilePath: service.dockerfilePath,
      envVars,
    },
    // "live" is reported below instead, because only here do we have the URL.
    (stage, detail) => {
      if (stage !== "live") emit(stage, stage === "failed" ? "failed" : "running", STAGE_DETAIL[stage] ?? detail);
    },
    {
      ...options.render,
      onServiceCreated: (serviceId) => {
        // A little earlier than now, so the first lines aren't missed.
        follower = followRenderLogs(serviceId, new Date(Date.now() - 10_000), (raw) => logs.add(raw), {
          ...options.render,
          intervalMs: options.logPollMs,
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
    });
    reporter.onDiagnosis?.(diagnosis);
    return {
      deployed,
      failure: { message: diagnosis.headline, explanation: diagnosis.whatHappened, logs: diagnosis.errorLines ?? [] },
    };
  }

  logs.stage("live", "Your app is live");
  emit("live", "done", result.url ? `Live at ${result.url}` : "Live", result.url ?? undefined);
  reporter.onSummary?.(successSummary(options.projectName, result.url, startedAt));
  return { deployed };
}

function successSummary(projectName: string, url: string | null, startedAt: number): DeploySummary {
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const took = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
  return {
    service: "backend",
    platform: "render",
    message: `The ${projectName} backend is running on Render${url ? ` at ${url}` : ""}. It took ${took}.`.slice(0, 300),
    ...(url ? { url } : {}),
    seconds,
  };
}

/**
 * Deploys everything in the plan that we can deploy today, in the order the
 * plan needs, and reports every step as it happens.
 */
export async function deployAll(options: DeployAllOptions, onEvent: OnEvent, reporter: Reporter = {}): Promise<DeployAllResult> {
  const services: DeployedService[] = [];
  const backends = backendsOf(options.plan);

  if (backends.length === 0 && options.plan.services.every((service) => service.role !== "backend")) {
    onEvent({
      role: "frontend",
      platform: "vercel",
      stage: "skipped",
      status: "skipped",
      detail: "This project has no backend, and deploying frontends isn't wired up yet.",
    });
    return { status: "failed", services, error: { message: "There is nothing we can deploy yet for this project.", logs: [] } };
  }

  // Step 1: every backend.
  for (const service of backends) {
    try {
      const { deployed, failure } = await deployBackend(service, options, onEvent, reporter);
      services.push(deployed);
      if (failure) return { status: "failed", services, error: failure };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onEvent({ role: "backend", platform: "render", stage: "failed", status: "failed", detail: message.slice(0, 300) });
      return { status: "failed", services, error: { message, logs: [] } };
    }
  }

  // Steps 2 and 3: not built yet, and said so rather than skipped in silence.
  const backendUrl = services.find((service) => service.role === "backend")?.url;

  for (const service of options.plan.services) {
    if (service.role === "frontend") {
      onEvent({
        role: "frontend",
        platform: "vercel",
        stage: "skipped",
        status: "skipped",
        detail: backendUrl
          ? `Deploying to Vercel isn't wired up yet. Set ${service.apiUrlEnvVar ?? "your API URL variable"} to ${backendUrl} when you deploy it yourself.`
          : "Deploying to Vercel isn't wired up yet.",
      });
    }
    if (service.role === "database") {
      onEvent({
        role: "database",
        platform: "neon",
        stage: "skipped",
        status: "skipped",
        detail: "Creating the database on Neon isn't wired up yet. Set DATABASE_URL on the backend by hand for now.",
      });
    }
  }

  return { status: services.some((service) => service.url) ? "live" : "failed", services };
}
