import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployRouter } from "./routes.js";
import { InMemoryDeploymentStore } from "./store.js";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-deploy-routes-"));
  tempDirs.push(dir);
  return dir;
}

function seedProject(
  dataDir: string,
  projectId: string,
  name: string,
  files: Record<string, string>,
): void {
  const projectDir = path.join(dataDir, "projects", projectId);
  const srcDir = path.join(projectDir, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(srcDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  fs.writeFileSync(
    path.join(projectDir, "meta.json"),
    JSON.stringify({ hash: "abc123", name, withheldSecretFiles: [] }),
  );
}

async function startTestApp(
  dataDir: string,
  token = "tok_test",
  rateLimit?: { windowMs?: number; maxRequests?: number },
) {
  const app = express();
  const store = new InMemoryDeploymentStore();
  app.use("/api", createDeployRouter(dataDir, { store, getToken: () => token, rateLimit }));

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind test server");
  return { baseUrl: `http://127.0.0.1:${address.port}`, store };
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("deploy routes", () => {
  it("deploys a supported static HTML project and never sends secret files", async () => {
    const dataDir = makeDataDir();
    const projectId = "11111111-1111-1111-1111-111111111111";
    seedProject(dataDir, projectId, "My Site", {
      "index.html": "<h1>Hello</h1>",
      ".env": "TOP_SECRET=do_not_send",
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ id: "dpl_abc", url: "my-site-123.vercel.app", readyState: "QUEUED" }),
        { status: 200 },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir);
    const res = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ deploymentId: "dpl_abc" });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.target).toBe("production");
    expect(body.files.map((f: { file: string }) => f.file)).toEqual(["index.html"]);
  });

  it("returns Vercel error response when Vercel rejects the deploy", async () => {
    const dataDir = makeDataDir();
    const projectId = "22222222-2222-2222-2222-222222222222";
    seedProject(dataDir, projectId, "My Site", {
      "index.html": "<h1>Hello</h1>",
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: "rate_limited", message: "Too many deployments." } }),
        { status: 429 },
      ),
    ) as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir);
    const res = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Too many deployments." });
  });

  it("refuses unsupported projects without calling Vercel", async () => {
    const dataDir = makeDataDir();
    const projectId = "33333333-3333-3333-3333-333333333333";
    seedProject(dataDir, projectId, "Flask API", {
      "requirements.txt": "flask==3.0.0\n",
      "app.py": "from flask import Flask\napp = Flask(__name__)\n",
    });

    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir);
    const res = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/cannot be deployed to vercel/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 404 for invalid or missing project ID", async () => {
    const dataDir = makeDataDir();
    const { baseUrl } = await startTestApp(dataDir);

    const badRes = await originalFetch(`${baseUrl}/api/projects/not-a-uuid/deploy`, {
      method: "POST",
    });
    expect(badRes.status).toBe(404);

    const missingRes = await originalFetch(
      `${baseUrl}/api/projects/44444444-4444-4444-4444-444444444444/deploy`,
      { method: "POST" },
    );
    expect(missingRes.status).toBe(404);
  });

  it("polls deployment status via GET /api/deployments/:id", async () => {
    const dataDir = makeDataDir();
    const { baseUrl, store } = await startTestApp(dataDir);
    store.save({
      id: "dpl_poll",
      projectId: "55555555-5555-5555-5555-555555555555",
      projectName: "demo-123",
      status: "queued",
      url: null,
      error: null,
      createdAt: new Date().toISOString(),
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ id: "dpl_poll", readyState: "READY", url: "demo-123.vercel.app" }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const res = await originalFetch(`${baseUrl}/api/deployments/dpl_poll`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ready",
      url: "https://demo-123.vercel.app",
      error: null,
    });

    const missing = await originalFetch(`${baseUrl}/api/deployments/dpl_unknown`);
    expect(missing.status).toBe(404);
  });

  it("returns 401 on deploy when user is not signed in", async () => {
    const dataDir = makeDataDir();
    const projectId = "66666666-6666-6666-6666-666666666666";
    seedProject(dataDir, projectId, "My Site", { "index.html": "<h1>Hi</h1>" });

    const app = express();
    app.use("/api", createDeployRouter(dataDir));
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");

    const res = await originalFetch(`http://127.0.0.1:${addr.port}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Connect your Vercel account before deploying." });
  });

  it("deletes extracted project folder after deploy, forwards teamId, and tracks history", async () => {
    const dataDir = makeDataDir();
    const projectId = "77777777-7777-7777-7777-777777777777";
    seedProject(dataDir, projectId, "Team App", { "index.html": "<h1>Team</h1>" });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_team", url: "team-app.vercel.app", readyState: "QUEUED" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_team", readyState: "READY", url: "team-app.vercel.app" }),
          { status: 200 },
        ),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir);
    const deployRes = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ teamId: "team_abc" }),
    });
    expect(deployRes.status).toBe(201);
    expect(fs.existsSync(path.join(dataDir, "projects", projectId))).toBe(false);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      "https://api.vercel.com/v13/deployments?teamId=team_abc",
    );

    const pollRes = await originalFetch(`${baseUrl}/api/deployments/dpl_team`);
    expect(pollRes.status).toBe(200);
    expect((fetchMock.mock.calls[1] as [string])[0]).toBe(
      "https://api.vercel.com/v13/deployments/dpl_team?teamId=team_abc",
    );

    const historyRes = await originalFetch(`${baseUrl}/api/deployments`);
    expect(historyRes.status).toBe(200);
    const history = (await historyRes.json()) as {
      deployments: Array<{ id: string; teamId: string | null; status: string }>;
    };
    expect(history.deployments).toHaveLength(1);
    expect(history.deployments[0]).toMatchObject({
      id: "dpl_team",
      teamId: "team_abc",
      status: "ready",
    });
  });

  it("shows reconnect message when Vercel returns 403 scope error", async () => {
    const dataDir = makeDataDir();
    const projectId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    seedProject(dataDir, projectId, "Scope App", { "index.html": "<h1>Hi</h1>" });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: "forbidden", message: "Not allowed" } }),
        { status: 403 },
      ),
    ) as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir);
    const res = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/approve access to all projects/i);
  });

  it("rate limits excessive deploy requests with 429", async () => {
    const dataDir = makeDataDir();
    const projectId = "88888888-8888-8888-8888-888888888888";
    seedProject(dataDir, projectId, "Rate App", { "index.html": "<h1>Hi</h1>" });

    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ id: "dpl_rl", url: "rl.vercel.app", readyState: "QUEUED" }),
          { status: 200 },
        ),
      ),
    ) as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir, "tok_test", {
      windowMs: 60_000,
      maxRequests: 1,
    });

    const first = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(first.status).toBe(201);

    const second = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
    });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
  });

  it("rejects invalid env payloads with 400 and forwards valid env vars", async () => {
    const dataDir = makeDataDir();
    const projectId = "99999999-9999-9999-9999-999999999999";
    seedProject(dataDir, projectId, "Env App", { "index.html": "<h1>Hi</h1>" });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "prj_1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_env", url: "env-app.vercel.app", readyState: "QUEUED" }),
          { status: 200 },
        ),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { baseUrl } = await startTestApp(dataDir);

    const badEnv = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ env: { "BAD-KEY": "123" } }),
    });
    expect(badEnv.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const goodEnv = await originalFetch(`${baseUrl}/api/projects/${projectId}/deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ env: { VITE_API_URL: "https://api.example.com" } }),
    });
    expect(goodEnv.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
