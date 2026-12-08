import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { Router, type Request } from "express";
import type { ProjectType } from "../../shared/plan.js";
import { analyzeProject } from "../analyzer/analyze.js";
import { readProjectFiles } from "./files.js";
import {
  getValidIntegrationAuth,
  pastedTokenKey,
  readIntegrationConfigFromEnv,
  type IntegrationConfig,
} from "./integration.js";
import { createDeployRateLimiter, type RateLimitOptions } from "./rateLimit.js";
import { InMemoryDeploymentStore, type DeploymentStore } from "./store.js";
import type { TokenStore } from "./tokenStore.js";
import {
  VercelApiError,
  checkUrlReachable,
  createDeployment,
  getDeployment,
} from "./vercel.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEAM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

type ProjectMeta = {
  hash: string;
  name: string;
  withheldSecretFiles: string[];
};

export type DeployRouterOptions = {
  store?: DeploymentStore;
  tokenStore?: TokenStore;
  getIntegrationConfig?: () => IntegrationConfig;
  getToken?: () => string | undefined;
  rateLimit?: RateLimitOptions;
};

type ResolvedDeployAuth =
  | { ok: true; token: string; userId?: string; teamId?: string }
  | { ok: false; status: number; error: string };

function sanitizeVercelName(projectName: string): string {
  const base = projectName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80);
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base || "project"}-${suffix}`;
}

function mapFramework(projectType: ProjectType): string | null {
  switch (projectType) {
    case "nextjs":
      return "nextjs";
    case "react-vite":
    case "vite-spa":
      return "vite";
    case "react-cra":
      return "create-react-app";
    default:
      return null;
  }
}

function parseTeamId(req: Request): { valid: true; teamId?: string } | { valid: false } {
  const raw = req.body?.teamId ?? req.query?.teamId;
  if (raw === undefined || raw === null || raw === "") {
    return { valid: true, teamId: undefined };
  }
  if (typeof raw !== "string" || !TEAM_ID_PATTERN.test(raw.trim())) {
    return { valid: false };
  }
  return { valid: true, teamId: raw.trim() };
}

function parseEnvVars(req: Request): { valid: true; env?: Record<string, string> } | { valid: false } {
  const raw = req.body?.env;
  if (raw === undefined || raw === null) {
    return { valid: true, env: undefined };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false };
  }

  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 100) {
    return { valid: false };
  }

  const env: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key) || typeof value !== "string" || value.length > 16_384) {
      return { valid: false };
    }
    if (value !== "") {
      env[key] = value;
    }
  }
  return { valid: true, env: Object.keys(env).length > 0 ? env : undefined };
}

async function resolveDeployAuth(
  req: Request,
  options: DeployRouterOptions,
): Promise<ResolvedDeployAuth> {
  if (options.getToken) {
    const token = options.getToken()?.trim();
    if (!token) {
      return { ok: false, status: 500, error: "Vercel deployment token is not configured." };
    }
    return { ok: true, token, userId: req.session?.vercel?.sessionKey ?? "dev" };
  }

  const config = (options.getIntegrationConfig ?? readIntegrationConfigFromEnv)();

  if (config.allowPastedToken && options.tokenStore && req.sessionID) {
    const pasted = await options.tokenStore.get(pastedTokenKey(req.sessionID));
    if (pasted?.accessToken) {
      return {
        ok: true,
        token: pasted.accessToken,
        userId: req.session?.vercel?.sessionKey ?? pastedTokenKey(req.sessionID),
      };
    }
  }

  const vercel = req.session?.vercel;
  if (vercel && options.tokenStore) {
    const resolved = await getValidIntegrationAuth(vercel.sessionKey, options.tokenStore, config);
    if (resolved) {
      return {
        ok: true,
        token: resolved.token,
        userId: vercel.sessionKey,
        teamId: resolved.teamId ?? undefined,
      };
    }
    return {
      ok: false,
      status: 401,
      error: "Your Vercel connection expired. Click Connect Vercel to reconnect.",
    };
  }

  if (process.env.ALLOW_DEV_VERCEL_TOKEN === "true") {
    const devToken = process.env.VERCEL_TOKEN?.trim();
    if (devToken) {
      return { ok: true, token: devToken, userId: "dev" };
    }
  }

  return { ok: false, status: 401, error: "Connect your Vercel account before deploying." };
}

function formatDeployError(error: VercelApiError): { status: number; message: string } {
  if (error.status === 403 || error.code === "forbidden" || error.code === "unauthorized") {
    return {
      status: 403,
      message:
        "Vercel doesn't have permission to deploy this project. Click Disconnect, then Connect Vercel again and approve access to all projects.",
    };
  }
  const status = error.status >= 400 && error.status < 500 ? error.status : 502;
  return { status, message: error.message };
}

export function createDeployRouter(dataDir: string, options: DeployRouterOptions = {}): Router {
  const projectsDir = path.join(dataDir, "projects");
  const store = options.store ?? new InMemoryDeploymentStore();
  const deployLimiter = createDeployRateLimiter({
    ...options.rateLimit,
    keyFn: options.rateLimit?.keyFn ?? ((req) => req.session?.vercel?.sessionKey ?? req.ip ?? "anonymous"),
  });
  const router = Router();

  router.use(express.json({ limit: "64kb" }));

  router.post("/projects/:id/deploy", deployLimiter, async (req, res) => {
    const auth = await resolveDeployAuth(req, options);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }

    const team = parseTeamId(req);
    if (!team.valid) {
      res.status(400).json({ error: "Invalid Vercel team ID." });
      return;
    }
    const targetTeamId = auth.teamId ?? team.teamId;

    const parsedEnv = parseEnvVars(req);
    if (!parsedEnv.valid) {
      res.status(400).json({ error: "Invalid environment variables." });
      return;
    }

    const id = String(req.params.id);
    const projectDir = path.join(projectsDir, id);
    const metaPath = path.join(projectDir, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ProjectMeta;
    const srcDir = path.join(projectDir, "src");

    const plan = await analyzeProject({
      projectDir: srcDir,
      projectName: meta.name,
      withheldSecretFiles: meta.withheldSecretFiles,
      aiMode: "auto",
      explain: "rules",
    });

    if (!plan.supported || plan.platform !== "vercel") {
      res.status(400).json({
        error: "This project cannot be deployed to Vercel right now.",
      });
      return;
    }

    const files = readProjectFiles(srcDir, plan.rootDirectory);
    if (files.length === 0) {
      res.status(400).json({ error: "No deployable files were found in this project." });
      return;
    }

    const vercelName = sanitizeVercelName(plan.projectName);
    try {
      const deployment = await createDeployment(auth.token, {
        name: vercelName,
        files,
        env: parsedEnv.env,
        teamId: targetTeamId,
        projectSettings: {
          framework: mapFramework(plan.projectType),
          installCommand: plan.installCommand,
          buildCommand: plan.buildCommand,
          outputDirectory: plan.outputDirectory,
        },
      });

      await store.save({
        id: deployment.id,
        userId: auth.userId,
        teamId: targetTeamId,
        projectId: id,
        projectName: vercelName,
        status: deployment.status,
        url: deployment.url,
        error: null,
        createdAt: new Date().toISOString(),
      });

      // Remove extracted source files now that Vercel has the uploaded project.
      fs.rmSync(projectDir, { recursive: true, force: true });

      res.status(201).json({ deploymentId: deployment.id });
    } catch (error) {
      if (error instanceof VercelApiError) {
        const formatted = formatDeployError(error);
        res.status(formatted.status).json({ error: formatted.message });
        return;
      }
      throw error;
    }
  });

  router.get("/deployments", async (req, res) => {
    const auth = await resolveDeployAuth(req, options);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }

    const items = await store.listByUser(auth.userId ?? "dev");
    res.json({
      deployments: items.map((d) => ({
        id: d.id,
        projectName: d.projectName,
        status: d.status,
        url: d.url,
        error: d.error,
        teamId: d.teamId ?? null,
        createdAt: d.createdAt,
      })),
    });
  });

  router.get("/deployments/:id", async (req, res) => {
    const auth = await resolveDeployAuth(req, options);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }

    const deploymentId = String(req.params.id);
    const existing = await store.get(deploymentId);
    if (!existing || (existing.userId && auth.userId && existing.userId !== auth.userId)) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }

    try {
      const live = await getDeployment(auth.token, deploymentId, existing.teamId);
      await store.update(deploymentId, {
        status: live.status,
        url: live.url,
        error: live.error,
      });

      const response: {
        status: typeof live.status;
        url: string | null;
        error: string | null;
        reachable?: boolean;
        protectionDetected?: boolean;
      } = {
        status: live.status,
        url: live.url,
        error: live.error,
      };

      if (req.query.checkReachable === "true" && live.status === "ready" && live.url) {
        const reach = await checkUrlReachable(live.url);
        response.reachable = reach.reachable;
        response.protectionDetected = reach.protectionDetected;
      }

      res.json(response);
    } catch (error) {
      if (error instanceof VercelApiError) {
        const formatted = formatDeployError(error);
        res.status(formatted.status).json({ error: formatted.message });
        return;
      }
      throw error;
    }
  });

  return router;
}
