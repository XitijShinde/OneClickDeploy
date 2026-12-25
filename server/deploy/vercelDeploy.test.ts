import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeployEvent, DeploySummary, Diagnosis, FriendlyStage, LogLine, Plan } from "../../shared/plan.js";
import { analyzeProject } from "../analyzer/analyze.js";
import { deployAll, splitEnvVars } from "./deployAll.js";
import type { FetchLike } from "./github.js";
import { createDeploymentStore } from "./records.js";
import { createDeployRouter } from "./routes.js";
import { frameworkOf, type VercelDeployOptions } from "./vercelDeploy.js";

const projects = path.resolve(import.meta.dirname, "../../test-projects");
const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  process.env.ENABLED_PLATFORMS = "vercel,render,neon";
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const planFor = (name: string) => analyzeProject({ projectDir: path.join(projects, name), projectName: name });

const FRONTEND_URL = "https://site.vercel.app";
const BACKEND_URL = "https://notes-api.onrender.com";

/** GitHub, Render and Vercel in one fake, so a whole deploy runs offline. */
function fakeWorld(options: { projectExists?: boolean; vercelState?: "READY" | "ERROR"; buildLog?: string[] } = {}) {
  const calls: { url: string; method: string; body: any }[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

    if (url.startsWith("https://api.github.com")) {
      if (url.endsWith("/user")) return json({ login: "deploy-bot" });
      if (/\/repos$/.test(url)) {
        return json({ name: "ocd-x-a1b2c3", full_name: "deploy-bot/ocd-x-a1b2c3", html_url: "https://github.com/deploy-bot/ocd-x-a1b2c3", default_branch: "main" }, 201);
      }
      if (/\/git\/ref\/heads\//.test(url)) return json({ object: { sha: "c1" } });
      if (/\/git\/commits\/c1$/.test(url)) return json({ tree: { sha: "t1" } });
      return json({ sha: "s", object: { sha: "s" } }, method === "POST" ? 201 : 200);
    }

    if (url.startsWith("https://api.render.com")) {
      if (url.endsWith("/v1/services") && method === "POST") return json({ service: { id: "srv-test1" } }, 201);
      if (/\/deploys\?limit=1$/.test(url)) return json([{ deploy: { id: "d", status: "live" } }]);
      if (/\/logs\?/.test(url)) return json({ logs: [] });
      if (/\/services\/srv-test1$/.test(url)) return json({ serviceDetails: { url: BACKEND_URL } });
      return json({});
    }

    if (url.startsWith("https://api.vercel.com")) {
      if (url.includes("/events")) {
        return json((options.buildLog ?? []).map((text, index) => ({ type: "stdout", payload: { id: `e${index}`, date: index + 1, text } })));
      }
      if (url.includes("/v13/deployments/")) {
        const state = options.vercelState ?? "READY";
        return json({ id: "dpl_1", readyState: state, url: "site-abc123-team.vercel.app", alias: ["site-abc123-team.vercel.app", "site.vercel.app"], errorMessage: state === "ERROR" ? "Command \"npm run build\" exited with 1" : undefined });
      }
      if (url.includes("/v13/deployments")) return json({ id: "dpl_1", url: "site-abc123.vercel.app", readyState: "QUEUED" });
      if (/\/v9\/projects\//.test(url)) return options.projectExists ? json({ id: "prj_other", name: "notes" }) : json({}, 404);
      return json({}, 200);
    }

    return new Response("ok", { status: 200 });
  };

  const find = (pattern: RegExp, method = "POST") => calls.filter((call) => pattern.test(call.url) && call.method === method);
  return { fetchImpl, calls, find };
}

async function run(plan: Plan, name: string, world: ReturnType<typeof fakeWorld>, extra: { vercel?: Partial<VercelDeployOptions> | null; envVars?: Record<string, string>; siteName?: string } = {}) {
  const events: DeployEvent[] = [];
  const logs: LogLine[] = [];
  const stages: FriendlyStage[] = [];
  const diagnoses: Diagnosis[] = [];
  const summaries: DeploySummary[] = [];
  const result = await deployAll(
    {
      projectDir: path.join(projects, name),
      projectName: name,
      plan,
      github: { token: "t", owner: "deploy-bot", retryDelayMs: 0, fetchImpl: world.fetchImpl },
      render: { apiKey: "k", ownerId: "tea-1", pollMs: 0, wakeTimeoutMs: 0, fetchImpl: world.fetchImpl },
      vercel: extra.vercel === null ? null : { token: "vercel-secret-token", ownedByServer: true, pollMs: 1, fetchImpl: world.fetchImpl, ...extra.vercel },
      envVars: extra.envVars,
      siteName: extra.siteName,
      provider: null,
      logPollMs: 5,
    },
    (event) => events.push(event),
    {
      onLogs: (lines) => logs.push(...lines),
      onStage: (stage) => stages.push(stage),
      onDiagnosis: (diagnosis) => diagnoses.push(diagnosis),
      onSummary: (summary) => summaries.push(summary),
    },
  );
  return { result, events, logs, stages, diagnoses, summaries };
}

async function fullstackPlan(): Promise<Plan> {
  const plan = await planFor("fullstack-express");
  return { ...plan, services: plan.services.map((s) => (s.role === "frontend" ? { ...s, apiUrlEnvVar: "VITE_API_URL" } : s)) };
}

describe("deploying a full-stack project", () => {
  it("deploys the backend, then the website with its address, then tells the backend", async () => {
    const world = fakeWorld();
    const { result, summaries } = await run(await fullstackPlan(), "fullstack-express", world, {
      envVars: { DATABASE_URL: "postgres://u:hunter2@db/x", VITE_TITLE: "Notes" },
    });

    expect(result.status).toBe("live");
    expect(result.services.map((s) => [s.role, s.url])).toEqual([
      ["backend", BACKEND_URL],
      ["frontend", FRONTEND_URL],
    ]);
    expect(summaries.map((s) => s.service)).toEqual(["backend", "frontend"]);

    // The website is built with the backend's address and only public settings.
    const vercelEnv = Object.fromEntries(world.find(/\/env\?/).map((call) => [call.body.key, call.body.value]));
    expect(vercelEnv).toEqual({ VITE_TITLE: "Notes", VITE_API_URL: BACKEND_URL });

    // The backend gets its own settings, then the website's address as well.
    expect(world.find(/\/v1\/services$/)[0].body.envVars).toEqual([{ key: "DATABASE_URL", value: "postgres://u:hunter2@db/x" }]);
    expect(world.find(/\/env-vars$/, "PUT")[0].body).toEqual([
      { key: "DATABASE_URL", value: "postgres://u:hunter2@db/x" },
      { key: "FRONTEND_URL", value: FRONTEND_URL },
    ]);

    const order = world.calls.map((call) => call.url);
    const first = (pattern: RegExp) => order.findIndex((url) => pattern.test(url));
    expect(first(/api\.render\.com\/v1\/services$/)).toBeLessThan(first(/\/v13\/deployments/));
    expect(first(/\/v13\/deployments/)).toBeLessThan(first(/\/env-vars$/));
  });

  it("keeps the backend alive on record when the website fails, and explains why", async () => {
    const world = fakeWorld({ vercelState: "ERROR", buildLog: ["Running \"npm run build\"", "token vercel-secret-token", "Error: Cannot find module 'react-router-dom'"] });
    const { result, diagnoses, logs, events } = await run(await fullstackPlan(), "fullstack-express", world);

    expect(result.status).toBe("failed");
    expect(result.services.map((s) => s.role)).toEqual(["backend", "frontend"]);
    expect(diagnoses).toHaveLength(1);
    expect(diagnoses[0].service).toBe("frontend");
    expect(events.at(-1)).toMatchObject({ role: "frontend", status: "failed" });
    // The backend isn't restarted for a website that doesn't exist.
    expect(world.find(/\/env-vars$/, "PUT")).toHaveLength(0);
    expect(logs.map((line) => line.text).join("\n")).not.toContain("vercel-secret-token");
  });
});

describe("using the name the user picked", () => {
  it("names the website and the backend after it, and says when the host chose another address", async () => {
    const world = fakeWorld();
    const { events } = await run(await fullstackPlan(), "fullstack-express", world, { siteName: "notes" });
    expect(world.find(/\/v1\/services$/)[0].body.name).toBe("notes-api");
    expect(world.find(/\/v13\/deployments/)[0].body.name).toBe("notes");
    const live = (role: string) => events.find((event) => event.role === role && event.stage === "live")!.detail;
    expect(live("backend")).toBe(`Live at ${BACKEND_URL}`);
    expect(live("frontend")).toContain("notes.vercel.app wasn't available");
  });

  it("never deploys over a Vercel project that already has the name", async () => {
    const world = fakeWorld({ projectExists: true });
    await run(await planFor("html-basic"), "html-basic", world, { siteName: "notes" });
    expect(world.find(/\/v13\/deployments/)[0].body.name).toMatch(/^notes-[0-9a-f]{6}$/);
  });
});

describe("deploying a website on its own", () => {
  it("uses only Vercel and records the project for cleanup", async () => {
    const world = fakeWorld({ buildLog: ["Running \"npm run build\"", "Deployment completed"] });
    const { result, stages } = await run(await planFor("react-basic"), "react-basic", world);

    expect(result.status).toBe("live");
    expect(result.services).toEqual([{ role: "frontend", platform: "vercel", url: FRONTEND_URL, serviceId: expect.stringMatching(/^react-basic-[0-9a-f]{6}$/) }]);
    expect(world.calls.every((call) => !call.url.includes("render.com") && !call.url.includes("github.com"))).toBe(true);
    expect(stages.at(-1)?.stage).toBe("live");
    expect(world.find(/\/v13\/deployments$/)[0].body.projectSettings.framework).toBe("vite");
  });

  it("never records a visitor's own Vercel project, so cleanup can't delete it", async () => {
    const world = fakeWorld();
    const { result } = await run(await planFor("react-basic"), "react-basic", world, { vercel: { ownedByServer: false } });

    expect(result.services[0].serviceId).toBeUndefined();
  });

  it("reads the framework from package.json", () => {
    expect(frameworkOf(path.join(projects, "fullstack-express", "client"))).toBe("vite");
    expect(frameworkOf(path.join(projects, "html-basic"))).toBeNull();
  });
});

describe("which settings go where", () => {
  it("keeps server secrets away from a website that has a backend", async () => {
    const env = { SECRET_KEY: "s", VITE_NAME: "n" };

    expect(splitEnvVars(await planFor("fullstack-express"), env)).toEqual({ frontend: { VITE_NAME: "n" }, backend: { SECRET_KEY: "s" } });
    expect(splitEnvVars(await planFor("react-basic"), env).frontend).toEqual(env);
  });
});

// Each test token signs in as the user of the same name.
const asUser = { verifyToken: async (token: string) => ({ id: token, email: `${token}@example.com`, name: token, avatarUrl: null, providers: ["email"] }) };

describe("the deploy route and Vercel", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vercel-routes-"));
  temporaryDirs.push(dataDir);
  const projectId = "22222222-2222-3333-4444-555555555555";

  async function post(fixture: string, body?: unknown) {
    const dir = path.join(dataDir, "projects", projectId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(path.join(projects, fixture), path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ hash: "h", name: fixture, withheldSecretFiles: [] }));

    const testUser = { id: "user-vercel-test", email: "test@example.com", name: "Test", avatarUrl: null, providers: ["google"] };
    const app = express();
    app.use(
      "/api",
      createDeployRouter(dataDir, createDeploymentStore(dataDir), {
        auth: { verifyToken: async (token) => (token === "test-token" ? testUser : null) },
      }),
    );
    const server = await new Promise<http.Server>((resolve) => {
      const started = app.listen(0, () => resolve(started));
    });
    try {
      const port = (server.address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/projects/${projectId}/deploy`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify(body ?? {}),
      });
      return { status: response.status, body: await response.json() };
    } finally {
      server.close();
    }
  }

  it("asks for a Vercel account before deploying a website", async () => {
    vi.stubEnv("ALLOW_DEV_VERCEL_TOKEN", "");
    const reply = await post("react-basic");

    expect(reply.status).toBe(401);
    expect(reply.body.error).toContain("Connect your Vercel account");
  });

  it("refuses settings the project never asked for", async () => {
    const reply = await post("react-basic", { env: { NODE_OPTIONS: "--require ./x.js" } });

    expect(reply.status).toBe(400);
  });

  it("lists saved deployments newest first without log payloads", async () => {
    const store = createDeploymentStore(dataDir);
    const older = store.create(projectId, "older-site", "owner_list");
    store.addLogs(older.id, [{ service: "frontend", platform: "vercel", ts: "2026-01-01T00:00:00Z", text: "secret-log", level: "info" }]);
    store.finish(older.id, {
      status: "live",
      services: [{ role: "frontend", platform: "vercel", url: "https://older-site.vercel.app" }],
    });

    // Ensure a strictly newer startedAt timestamp on the second record.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const newer = store.create(projectId, "newer-site", "owner_list");
    store.finish(newer.id, {
      status: "failed",
      services: [],
      error: { message: "Build failed", logs: ["err"] },
    });

    const app = express();
    app.use("/api", createDeployRouter(dataDir, store, { auth: asUser }));
    const server = await new Promise<http.Server>((resolve) => {
      const started = app.listen(0, () => resolve(started));
    });
    try {
      const port = (server.address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/deployments`, { headers: { Authorization: "Bearer owner_list" } });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        deployments: Array<{ id: string; projectName: string; status: string; logs?: unknown; error?: { message: string } }>;
      };
      expect(body.deployments.map((d) => d.projectName)).toEqual(["newer-site", "older-site"]);
      expect(body.deployments[0].error).toEqual({ message: "Build failed" });
      expect(body.deployments[1].logs).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("rate-limits excessive deploy requests with Retry-After", async () => {
    const dir = path.join(dataDir, "projects", projectId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(path.join(projects, "react-basic"), path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ hash: "h", name: "react-basic", withheldSecretFiles: [] }));
    vi.stubEnv("ALLOW_DEV_VERCEL_TOKEN", "");

    const app = express();
    app.use(
      "/api",
      createDeployRouter(dataDir, createDeploymentStore(dataDir), {
        rateLimit: { maxRequests: 2, windowMs: 60_000 },
        auth: asUser,
      }),
    );
    const server = await new Promise<http.Server>((resolve) => {
      const started = app.listen(0, () => resolve(started));
    });
    try {
      const port = (server.address() as { port: number }).port;
      const url = `http://127.0.0.1:${port}/api/projects/${projectId}/deploy`;
      const first = await fetch(url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer owner_a" }, body: "{}" });
      const second = await fetch(url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer owner_a" }, body: "{}" });
      const third = await fetch(url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer owner_a" }, body: "{}" });

      expect(first.status).toBe(401);
      expect(second.status).toBe(401);
      expect(third.status).toBe(429);
      expect(Number(third.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      server.close();
    }
  });

  it("lets only the signed-in owner see a deployment, and supports checkReachable=true", async () => {
    const store = createDeploymentStore(dataDir);
    const ownedByA = store.create(projectId, "site-a", "owner_a");
    store.finish(ownedByA.id, {
      status: "live",
      services: [{ role: "frontend", platform: "vercel", url: "https://site-a.vercel.app" }],
    });
    const ownedByB = store.create(projectId, "site-b", "owner_b");
    store.finish(ownedByB.id, { status: "live", services: [] });

    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dataDir, "deployments", `${ownedByA.id}.json`)).mode & 0o777).toBe(0o600);
    }

    const app = express();
    app.use("/api", createDeployRouter(dataDir, store, { auth: asUser }));

    const server = await new Promise<http.Server>((resolve) => {
      const started = app.listen(0, () => resolve(started));
    });
    const originalFetch = globalThis.fetch;
    try {
      const port = (server.address() as { port: number }).port;

      expect((await originalFetch(`http://127.0.0.1:${port}/api/deployments`)).status).toBe(401);

      const listA = await originalFetch(`http://127.0.0.1:${port}/api/deployments`, {
        headers: { Authorization: "Bearer owner_a" },
      });
      expect(listA.status).toBe(200);
      expect(((await listA.json()) as { deployments: Array<{ projectName: string }> }).deployments.map((d) => d.projectName)).toEqual([
        "site-a",
      ]);

      const forbiddenGet = await originalFetch(`http://127.0.0.1:${port}/api/deployments/${ownedByA.id}`, {
        headers: { Authorization: "Bearer owner_b" },
      });
      expect(forbiddenGet.status).toBe(403);

      const forbiddenStream = await originalFetch(`http://127.0.0.1:${port}/api/deployments/${ownedByA.id}/stream`, {
        headers: { Authorization: "Bearer owner_b" },
      });
      expect(forbiddenStream.status).toBe(403);

      globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 })) as unknown as typeof fetch;
      const reachRes = await originalFetch(`http://127.0.0.1:${port}/api/deployments/${ownedByA.id}?checkReachable=true`, {
        headers: { Authorization: "Bearer owner_a" },
      });
      expect(reachRes.status).toBe(200);
      expect(await reachRes.json()).toMatchObject({
        id: ownedByA.id,
        reachable: true,
        protectionDetected: false,
      });
    } finally {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
      server.close();
    }
  });
});
