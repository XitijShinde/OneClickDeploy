import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { DeployEvent, DeploySummary, Diagnosis, FriendlyStage, LogLine, Plan } from "../../shared/plan.js";
import { analyzeProject } from "../analyzer/analyze.js";
import { deployAll } from "./deployAll.js";
import type { FetchLike } from "./github.js";
import { createDeploymentStore } from "./records.js";
import { createDeployRouter } from "./routes.js";

const projects = path.resolve(import.meta.dirname, "../../test-projects");
const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.ENABLED_PLATFORMS = "vercel,render,neon";
});

const planFor = (name: string) => analyzeProject({ projectDir: path.join(projects, name), projectName: name });

/**
 * One fake for both services, so a whole deployment can run without a network.
 * `renderStatuses` walks the deploy from building to live, or to a failure.
 */
function fakeWorld(options: { renderStatuses?: string[]; logs?: string[] } = {}) {
  const calls: { url: string; method: string; body: any }[] = [];
  const statuses = [...(options.renderStatuses ?? ["live"])];
  let blobs = 0;

  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

    if (url.startsWith("https://api.github.com")) {
      if (url.endsWith("/user")) return json({ login: "deploy-bot" });
      if (/\/repos$/.test(url) && method === "POST") {
        return json(
          {
            name: "ocd-test-a1b2c3",
            full_name: "deploy-bot/ocd-test-a1b2c3",
            html_url: "https://github.com/deploy-bot/ocd-test-a1b2c3",
            default_branch: "main",
          },
          201,
        );
      }
      if (/\/git\/ref\/heads\//.test(url)) return json({ object: { sha: "first-commit" } });
      if (/\/git\/commits\/first-commit$/.test(url)) return json({ tree: { sha: "first-tree" } });
      if (/\/git\/blobs$/.test(url)) return json({ sha: `blob-${++blobs}` }, 201);
      if (/\/git\/trees$/.test(url)) return json({ sha: "new-tree" }, 201);
      if (/\/git\/commits$/.test(url)) return json({ sha: "new-commit" }, 201);
      if (/\/git\/refs\/heads\//.test(url)) return json({ object: { sha: "new-commit" } });
    }

    if (url.startsWith("https://api.render.com")) {
      if (url.endsWith("/v1/services") && method === "POST") {
        return json({ service: { id: "srv-test1", serviceDetails: { url: "https://notes-api.onrender.com" } } }, 201);
      }
      if (/\/deploys\?limit=1$/.test(url)) {
        const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
        return json([{ deploy: { id: "dep-1", status } }]);
      }
      if (/\/logs\?/.test(url)) return json({ logs: (options.logs ?? []).map((message) => ({ message })) });
      if (/\/services\/srv-[\w-]+$/.test(url)) return json({ serviceDetails: { url: "https://notes-api.onrender.com" } });
    }

    return new Response("ok", { status: 200 });
  };

  return {
    fetchImpl,
    calls,
    treePaths: (): string[] =>
      (calls.find((call) => /\/git\/trees$/.test(call.url))?.body?.tree ?? []).map((entry: any) => entry.path),
    renderBody: () => calls.find((call) => call.url.endsWith("/v1/services") && call.method === "POST")?.body,
  };
}

const run = async (name: string, world: ReturnType<typeof fakeWorld>, plan?: Plan) => {
  const events: DeployEvent[] = [];
  const logs: LogLine[] = [];
  const friendly: FriendlyStage[] = [];
  const diagnoses: Diagnosis[] = [];
  const summaries: DeploySummary[] = [];
  const result = await deployAll(
    {
      projectDir: path.join(projects, name),
      projectName: name,
      plan: plan ?? (await planFor(name)),
      github: { token: "t", owner: "deploy-bot", retryDelayMs: 0, fetchImpl: world.fetchImpl },
      render: { apiKey: "k", ownerId: "tea-1", pollMs: 0, wakeTimeoutMs: 0, fetchImpl: world.fetchImpl },
      provider: null,
      logPollMs: 5,
    },
    (event) => events.push(event),
    {
      onLogs: (lines) => logs.push(...lines),
      onStage: (stage) => friendly.push(stage),
      onDiagnosis: (diagnosis) => diagnoses.push(diagnosis),
      onSummary: (summary) => summaries.push(summary),
    },
  );
  return { result, events, stages: events.map((event) => `${event.role}:${event.stage}`), logs, friendly, diagnoses, summaries };
};

describe("deploying a backend", () => {
  it("pushes to GitHub first, then creates the Render service", async () => {
    const world = fakeWorld({ renderStatuses: ["build_in_progress", "live"] });
    const { result, stages } = await run("backend-flask", world);

    expect(stages).toEqual([
      "backend:pushing",
      "backend:pushing",
      "backend:building",
      "backend:live",
      // The database can't be created yet, and says so instead of going quiet.
      "database:skipped",
    ]);
    expect(result.status).toBe("live");
    expect(result.services[0]).toMatchObject({
      role: "backend",
      platform: "render",
      url: "https://notes-api.onrender.com",
      serviceId: "srv-test1",
      repoName: "ocd-test-a1b2c3",
    });
  });

  it("gives Render the plan's own commands, and the repo root", async () => {
    const world = fakeWorld();
    await run("backend-flask", world);

    expect(world.renderBody()).toMatchObject({
      // Unique per deploy, so redeploying the same project never clashes.
      name: "backend-flask-api-a1b2c3",
      repo: "https://github.com/deploy-bot/ocd-test-a1b2c3",
      branch: "main",
      // Only the backend folder was pushed, so it is the repository root.
      rootDir: "",
      serviceDetails: {
        runtime: "python",
        plan: "free",
        envSpecificDetails: {
          buildCommand: "pip install -r requirements.txt",
          startCommand: "gunicorn app:app --bind 0.0.0.0:$PORT",
        },
      },
    });
  });

  it("pushes the generated Dockerfile for a project that needs one", async () => {
    const world = fakeWorld();
    await run("needs-docker-opencv", world);

    expect(world.treePaths()).toContain("Dockerfile");
    expect(world.renderBody().serviceDetails.runtime).toBe("docker");
    expect(world.renderBody().serviceDetails.envSpecificDetails).toEqual({ dockerfilePath: "Dockerfile", dockerContext: "." });
  });

  it("stops at the failed step and keeps what it already knows", async () => {
    const world = fakeWorld({
      renderStatuses: ["build_in_progress", "build_failed"],
      logs: ["ModuleNotFoundError: No module named 'flask_cors'"],
    });
    const { result, events } = await run("backend-flask", world);

    expect(result.status).toBe("failed");
    // The repo and service are still recorded, so cleanup can remove them.
    expect(result.services[0]).toMatchObject({ repoName: "ocd-test-a1b2c3", serviceId: "srv-test1" });
    expect(result.error?.message).toContain("flask_cors");
    expect(result.error?.explanation).toContain("requirements.txt");
    expect(result.error?.logs).toContain("ModuleNotFoundError: No module named 'flask_cors'");

    // Nothing after the failure is attempted.
    expect(events.at(-1)?.status).toBe("failed");
    expect(events.some((event) => event.role === "database")).toBe(false);
  });

  it("turns the Render log into friendly steps and a success summary", async () => {
    const world = fakeWorld({
      renderStatuses: ["build_in_progress", "live"],
      logs: [
        "==> Cloning from https://github.com/deploy-bot/ocd-test-a1b2c3",
        "==> Running build command 'pip install -r requirements.txt'...",
        "Collecting flask",
        "Successfully installed Flask-3.0.0 gunicorn-22.0.0 flask-cors-4.0.0",
        "==> Build successful 🎉",
        "==> Running 'gunicorn app:app --bind 0.0.0.0:$PORT'",
        "[INFO] Listening at: http://0.0.0.0:10000",
        "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        "==> Your service is live 🎉",
      ],
    });
    const { friendly, summaries, logs, diagnoses } = await run("backend-flask", world);

    // Steps only move forward. A step may be updated, as here when the count is known.
    expect([...new Set(friendly.map((stage) => stage.stage))]).toEqual(["code", "install", "build", "start", "live"]);
    expect(friendly.filter((stage) => stage.stage === "install").at(-1)?.message).toBe("Installed 3 packages your project needs");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ service: "backend", platform: "render", url: "https://notes-api.onrender.com" });
    expect(summaries[0].message).toContain("Render");
    expect(diagnoses).toEqual([]);

    // Every line arrives once, and no secret reaches the browser.
    expect(new Set(logs.map((line) => line.text)).size).toBe(logs.length);
    expect(logs.map((line) => line.text).join("\n")).not.toContain("ghp_abcdefghij");
  });

  it("sends one diagnosis with a fix when the deploy fails", async () => {
    const world = fakeWorld({
      renderStatuses: ["build_in_progress", "build_failed"],
      logs: [
        "==> Running 'gunicorn app:app'",
        "Traceback (most recent call last):",
        '  File "/opt/render/project/src/app.py", line 3, in <module>',
        "    from flask_cors import CORS",
        "ModuleNotFoundError: No module named 'flask_cors'",
        "==> Exited with status 1",
      ],
    });
    const { diagnoses, summaries } = await run("backend-flask", world);

    expect(summaries).toEqual([]);
    expect(diagnoses).toHaveLength(1);
    expect(diagnoses[0]).toMatchObject({ service: "backend", source: "rules", file: "app.py", line: 3, confidence: "high" });
    expect(diagnoses[0].fixSteps.join(" ")).toContain("flask-cors");
  });

  it("explains a push failure in words, without a half-made deployment", async () => {
    const world = fakeWorld();
    const broken: FetchLike = async (url, init) =>
      url.endsWith("/user") ? new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }) : world.fetchImpl(url, init);

    const events: DeployEvent[] = [];
    const result = await deployAll(
      {
        projectDir: path.join(projects, "backend-flask"),
        projectName: "backend-flask",
        plan: await planFor("backend-flask"),
        github: { token: "t", owner: "deploy-bot", retryDelayMs: 0, fetchImpl: broken },
        render: { apiKey: "k", ownerId: "tea-1", pollMs: 0, fetchImpl: world.fetchImpl },
        provider: null,
      },
      (event) => events.push(event),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/GITHUB_TOKEN/);
    expect(result.services).toEqual([]);
  });

  it("still records the repository when Render refuses the service, so cleanup can delete it", async () => {
    const world = fakeWorld();
    const refusing: FetchLike = async (url, init) =>
      url.endsWith("/v1/services") && init?.method === "POST"
        ? new Response(JSON.stringify({ message: "name: (backend-flask-api) already in use" }), { status: 400 })
        : world.fetchImpl(url, init);

    const events: DeployEvent[] = [];
    const result = await deployAll(
      {
        projectDir: path.join(projects, "backend-flask"),
        projectName: "backend-flask",
        plan: await planFor("backend-flask"),
        github: { token: "t", owner: "deploy-bot", retryDelayMs: 0, fetchImpl: world.fetchImpl },
        render: { apiKey: "k", ownerId: "tea-1", pollMs: 0, fetchImpl: refusing },
        provider: null,
      },
      (event) => events.push(event),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("already in use");
    expect(result.services).toEqual([{ role: "backend", platform: "render", repoName: "ocd-test-a1b2c3" }]);
    expect(events.at(-1)).toMatchObject({ stage: "failed", status: "failed" });
  });
});

describe("a project with no backend", () => {
  it("says the frontend can't be deployed yet instead of pretending", async () => {
    const world = fakeWorld();
    const { result, stages } = await run("react-basic", world);

    expect(stages).toEqual(["frontend:skipped"]);
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("nothing we can deploy");
    // Nothing was created anywhere.
    expect(world.calls).toHaveLength(0);
  });

  it("tells a full-stack project which variable to set by hand", async () => {
    const world = fakeWorld();
    const { events } = await run("fullstack-express", world);
    const frontend = events.find((event) => event.role === "frontend")!;

    expect(frontend.status).toBe("skipped");
    expect(frontend.detail).toContain("https://notes-api.onrender.com");
  });
});

describe("the deploy routes", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-routes-"));
  temporaryDirs.push(dataDir);

  const projectId = "11111111-2222-3333-4444-555555555555";

  const seed = (fixture: string) => {
    const dir = path.join(dataDir, "projects", projectId);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.cpSync(path.join(projects, fixture), path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ hash: "h", name: fixture, withheldSecretFiles: [] }));
  };

  const testUser = { id: "user-deploy-test", email: "test@example.com", name: "Test", avatarUrl: null, providers: ["email"] };
  const authHeaders = { Authorization: "Bearer test-token" };

  const serve = async (): Promise<{ base: string; close: () => void }> => {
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
    const port = (server.address() as { port: number }).port;
    return { base: `http://127.0.0.1:${port}`, close: () => server.close() };
  };

  it("refuses to deploy a project with blockers", async () => {
    seed("broken-hardcoded-port");
    const { base, close } = await serve();
    try {
      const response = await fetch(`${base}/api/projects/${projectId}/deploy`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("The server listens on port 5000");
    } finally {
      close();
    }
  });

  it("404s for a project and a deployment that don't exist", async () => {
    const { base, close } = await serve();
    try {
      const missingProject = await fetch(`${base}/api/projects/99999999-2222-3333-4444-555555555555/deploy`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(missingProject.status).toBe(404);

      const missingDeployment = await fetch(`${base}/api/deployments/not-a-real-id`, {
        headers: authHeaders,
      });
      expect(missingDeployment.status).toBe(404);
    } finally {
      close();
    }
  });

  it("keeps a readable record of a deployment", () => {
    const store = createDeploymentStore(dataDir);
    const record = store.create(projectId, "backend-flask");

    store.addEvent(record.id, { role: "backend", platform: "render", stage: "pushing", status: "running", detail: "Copying" });
    store.finish(record.id, {
      status: "live",
      services: [{ role: "backend", platform: "render", url: "https://x.onrender.com", serviceId: "srv-1", repoName: "ocd-x" }],
    });

    const saved = createDeploymentStore(dataDir).get(record.id)!;
    expect(saved.status).toBe("live");
    expect(saved.events).toHaveLength(1);
    expect(saved.services[0].serviceId).toBe("srv-1");
    expect(saved.finishedAt).toBeTruthy();
  });
});
