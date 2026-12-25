import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import { createMemoryDashboardRepo } from "../db/memoryRepo.js";
import { createDeploymentStore } from "./records.js";
import { createDeployRouter } from "./routes.js";
import { fingerprintOf, plainName, similarity } from "./update.js";

const fixture = path.resolve(import.meta.dirname, "../../test-projects/fullstack-express");
const SITE = "https://my-app.vercel.app";
const API = "https://my-app-api.onrender.com";
const OLD = "00000000-0000-4000-8000-000000000001";
const NEW = "00000000-0000-4000-8000-000000000002";
const KEY = "gsk-old-saved-value";

const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.stubEnv("ENABLED_PLATFORMS", "vercel,render,neon");
  vi.stubEnv("GITHUB_TOKEN", "t");
  vi.stubEnv("GITHUB_OWNER", "deploy-bot");
  vi.stubEnv("RENDER_API_KEY", "k");
  vi.stubEnv("RENDER_OWNER_ID", "tea-1");
  vi.stubEnv("RENDER_FALLBACK_SERVICE_ID", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
});
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-update-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe("recognising a project by its code", () => {
  const files = { "app.py": "one", "util.py": "two", "README.md": "three", "requirements.txt": "flask" };

  it("still knows a project after a file changed and its folder was renamed", () => {
    const before = fingerprintOf(write(tempDir(), files));
    const renamed = Object.fromEntries(Object.entries({ ...files, "app.py": "changed" }).map(([name, text]) => [`new-folder/${name}`, text]));
    expect(similarity(before, fingerprintOf(write(tempDir(), renamed)))).toBe(0.75);
  });

  it("doesn't confuse two different projects", () => {
    const other = write(tempDir(), { "main.py": "a", "db.py": "b", "requirements.txt": "flask" });
    expect(similarity(fingerprintOf(write(tempDir(), files)), fingerprintOf(other))).toBeLessThan(0.5);
    expect(similarity([], [])).toBe(0);
  });

  it("never reads secret files", () => {
    const dir = write(tempDir(), files);
    const before = fingerprintOf(dir);
    write(dir, { ".env": "SECRET=1" });
    expect(fingerprintOf(dir)).toEqual(before);
  });

  it("ignores the endings browsers and GitHub add to a zip's name", () => {
    expect(["My-App.zip", "my-app (2)", "my-app-main"].map(plainName)).toEqual(["my-app", "my-app", "my-app"]);
  });
});

/** GitHub, Render and Vercel, already running one full-stack project. */
function fakeHosts(options: { takenAddress?: string; siteGone?: boolean; envStatus?: number; newDeploy?: string } = {}) {
  const calls: { url: string; method: string; body: any }[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

    if (/\.(vercel|onrender)\.(app|com)$/.test(new URL(url).host) && !url.startsWith("https://api.") && options.takenAddress !== undefined) {
      if (url.includes(options.takenAddress || "nothing-is-taken")) return new Response("ok");
      return new Response("", { status: 404, headers: { "x-vercel-error": "DEPLOYMENT_NOT_FOUND", "x-render-routing": "no-server" } });
    }
    if (url.startsWith("https://api.github.com")) {
      if (method === "POST" && /\/repos$/.test(url)) {
        return json({ name: "ocd-n-a1", full_name: "deploy-bot/ocd-n-a1", html_url: "https://github.com/deploy-bot/ocd-n-a1", default_branch: "main" }, 201);
      }
      if (url.endsWith("/user")) return json({ login: "deploy-bot" });
      if (url.endsWith("/repos/deploy-bot/ocd-my-app-abc123")) {
        return json({ name: "ocd-my-app-abc123", full_name: "deploy-bot/ocd-my-app-abc123", html_url: "https://github.com/deploy-bot/ocd-my-app-abc123" });
      }
      return json({ sha: "s", object: { sha: "s" }, tree: { sha: "t" } });
    }
    if (url.startsWith("https://api.render.com")) {
      if (/\/env-vars\?/.test(url)) {
        return json([["GROQ_API_KEY", KEY], ["DATABASE_URL", "postgres://saved-db"], ["FRONTEND_URL", SITE]].map(([key, value]) => ({ envVar: { key, value } })), options.envStatus);
      }
      if (/\/deploys\/dep-new$/.test(url)) return json({ id: "dep-new", status: options.newDeploy ?? "live" });
      // The version that was live before the update.
      if (/\/deploys\?limit=1$/.test(url)) return json([{ deploy: { id: "dep-old", status: "live" } }]);
      if (/\/deploys$/.test(url)) return json({ id: "dep-new" }, 201);
      if (/\/logs\?/.test(url)) return json({ logs: [] });
      if (/\/services\/srv-1$/.test(url)) {
        return json({ id: "srv-1", repo: "https://github.com/deploy-bot/ocd-my-app-abc123", branch: "main", serviceDetails: { url: API, runtime: "node" } });
      }
      return json({});
    }
    if (url.startsWith("https://api.vercel.com")) {
      if (/\/v9\/projects\/my-notes$/.test(url)) return json({ error: { code: "not_found" } }, 404);
      if (/\/projects\/prj_1$/.test(url)) return options.siteGone ? json({ error: { code: "not_found" } }, 404) : json({ id: "prj_1", name: "my-app-f00d" });
      if (url.includes("/events")) return json([]);
      if (url.includes("/v13/deployments")) return json({ id: "dpl_2", projectId: "prj_1", readyState: "READY", url: "my-app.vercel.app", alias: ["my-app.vercel.app"] });
      return json({ envs: [] });
    }
    return new Response("ok");
  });
  const find = (method: string, pattern: RegExp) => calls.filter((call) => call.method === method && pattern.test(call.url));
  return { calls, find };
}

/** Our server with Alice's "my-app" already deployed, and a changed zip uploaded. */
async function startApp() {
  const dataDir = tempDir();
  const repo = createMemoryDashboardRepo();
  const store = createDeploymentStore(dataDir);
  const upload = (id: string, name: string, extra: Record<string, string> = {}) => {
    const src = path.join(dataDir, "projects", id, "src");
    fs.cpSync(fixture, src, { recursive: true });
    write(src, extra);
    fs.writeFileSync(path.join(dataDir, "projects", id, "meta.json"), JSON.stringify({ hash: "h", name, withheldSecretFiles: [], ownerUserId: "alice" }));
  };
  const project = await repo.upsertProject({ userId: "alice", appProjectId: OLD, name: "my-app", framework: null, projectType: "fullstack" });
  await repo.createDeploymentRows("alice", project.id, "first", [
    { provider: "render", componentType: "backend" },
    { provider: "vercel", componentType: "frontend" },
  ]);
  await repo.updateComponentDeployment("alice", "first", "render", "backend", { status: "live", providerResourceId: "srv-1", liveUrl: API });
  await repo.updateComponentDeployment("alice", "first", "vercel", "frontend", { status: "live", providerResourceId: "my-app-f00d", vercelProjectId: "prj_1", liveUrl: SITE });

  const hostingRepo = {
    isConfigured: () => true,
    getDecryptedCredentials: async () => ({ account: { id: "acc", tokenExpiresAt: null, teamId: null, providerAccountId: null, accountName: "Alice" }, accessToken: "vercel-token" }),
    getSafeAccount: async () => null,
    touchLastUsed: async () => {},
    markStatus: async () => null,
  } as unknown as HostingAccountsRepository;
  const app = express();
  const verifyToken = async (token: string) => ({ id: token, email: null, name: token, avatarUrl: null, providers: [] }) as never;
  app.use("/api", createDeployRouter(dataDir, store, { dashboardRepo: repo, hostingRepo, auth: { verifyToken } }));
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  cleanups.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;

  const previous = async (id: string, user = "alice") =>
    (await fetch(`${base}/projects/${id}/previous`, { headers: { Authorization: `Bearer ${user}` } })).json() as Promise<{ previous: { id: string } | null }>;
  const deploy = async (id: string, body: object) => {
    const response = await fetch(`${base}/projects/${id}/deploy`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: (await response.json()) as { deploymentId?: string; error?: string } };
  };
  const finished = (id: string) =>
    vi.waitFor(
      () => {
        const record = store.get(id)!;
        if (record.status === "running") throw new Error("still running");
        return record;
      },
      { timeout: 8_000 },
    );
  const nameCheck = (query: string, token = "alice") => fetch(`${base}/site-name?${query}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { repo, project, upload, previous, deploy, finished, nameCheck };
}

const NEEDS_KEY = { "server/key.js": "const key = process.env.GROQ_API_KEY;" };

describe("coming back with a new version", () => {
  it("finds the earlier project by name, and by code once it has been deployed", async () => {
    fakeHosts();
    const app = await startApp();
    app.upload(NEW, "my-app (1)");
    expect((await app.previous(NEW)).previous?.id).toBe(app.project.id);

    const { data } = await app.deploy(NEW, { updateProjectId: app.project.id });
    await app.finished(data.deploymentId!);
    app.upload(OLD, "a-totally-different-name", { "server/extra.js": "// new" });
    expect((await app.previous(OLD)).previous?.id).toBe(app.project.id);
  });

  it("says nothing for a different project or another user's", async () => {
    const app = await startApp();
    app.upload(NEW, "something-else");
    expect((await app.previous(NEW)).previous).toBeNull();
    app.project.userId = "x";
    app.repo.projects[0].userId = "bob";
    app.upload(NEW, "my-app");
    expect((await app.previous(NEW)).previous).toBeNull();
    expect(await app.previous(NEW, "bob")).toHaveProperty("error");
  });
});

describe("updating a project", () => {
  it("puts the new code in the same places and keeps the saved settings", async () => {
    const hosts = fakeHosts();
    const app = await startApp();
    app.upload(NEW, "my-app", NEEDS_KEY);
    // The key is required, but it is already saved on Render.
    const { status, data } = await app.deploy(NEW, { updateProjectId: app.project.id });
    expect(data.error).toBeUndefined();
    expect(status).toBe(202);
    const record = await app.finished(data.deploymentId!);
    expect(record.status).toBe("live");
    expect(record.services.map((service) => service.url)).toEqual([API, SITE]);

    // Nothing new was created anywhere.
    expect(hosts.find("POST", /\/(user\/repos|orgs\/.*\/repos)$/)).toHaveLength(0);
    expect(hosts.find("POST", /\/v1\/services$/)).toHaveLength(0);
    expect(hosts.find("POST", /\/v10\/projects(\?|$)/)).toHaveLength(0);
    expect(app.repo.projects).toHaveLength(1);
    expect(app.repo.deployments.filter((row) => row.projectId === app.project.id)).toHaveLength(4);

    // Files missing from the new zip disappear, because the list isn't added to the old one.
    expect(hosts.find("POST", /\/git\/trees$/)[0].body).not.toHaveProperty("base_tree");
    expect(hosts.find("POST", /\/v13\/deployments/)[0].body).toMatchObject({ name: "my-app-f00d", project: "prj_1" });

    const saved = hosts.find("PUT", /\/env-vars$/);
    expect(saved).toHaveLength(1); // The address didn't change, so there is no second restart.
    expect(saved[0].body).toEqual(expect.arrayContaining([{ key: "GROQ_API_KEY", value: KEY }, { key: "FRONTEND_URL", value: SITE }]));
    expect(JSON.stringify(record)).not.toContain(KEY);
    await vi.waitFor(() => expect(app.repo.projects[0].activeOperation).toBeNull());
  });

  it("a newly typed setting replaces the saved one", async () => {
    const hosts = fakeHosts();
    const app = await startApp();
    app.upload(NEW, "my-app", NEEDS_KEY);
    const { data } = await app.deploy(NEW, { updateProjectId: app.project.id, env: { GROQ_API_KEY: "gsk-new-value" } });
    await app.finished(data.deploymentId!);
    expect(hosts.find("PUT", /\/env-vars$/)[0].body).toContainEqual({ key: "GROQ_API_KEY", value: "gsk-new-value" });
  });

  it("doesn't mistake the old live version for the new one", async () => {
    fakeHosts({ newDeploy: "build_failed" });
    const app = await startApp();
    app.upload(NEW, "my-app");
    const { data } = await app.deploy(NEW, { updateProjectId: app.project.id });
    expect((await app.finished(data.deploymentId!)).status).toBe("failed");
  });

  it("stops before changing anything when it can't be done safely", async () => {
    const app = await startApp();
    app.upload(NEW, "my-app", { "server/key.js": "const key = process.env.OPENAI_API_KEY;" });
    const update = { updateProjectId: app.project.id };

    const gone = fakeHosts({ siteGone: true });
    expect(await app.deploy(NEW, update)).toMatchObject({ status: 409, data: { error: expect.stringContaining("Deploy as new project") } });

    // The saved settings couldn't be read, so writing them back would lose them.
    vi.unstubAllGlobals();
    const unreadable = fakeHosts({ envStatus: 500 });
    expect((await app.deploy(NEW, update)).status).toBe(502);

    vi.unstubAllGlobals();
    const hosts = fakeHosts();
    expect((await app.deploy(NEW, update)).data.error).toContain("OPENAI_API_KEY");

    const typed = { ...update, env: { OPENAI_API_KEY: "sk-test-value" } };
    app.repo.projects[0].activeOperation = "redeploy";
    app.repo.projects[0].activeOperationStartedAt = new Date().toISOString();
    expect((await app.deploy(NEW, typed)).data.error).toContain("already being updated");

    app.repo.projects[0].userId = "bob";
    expect((await app.deploy(NEW, typed)).status).toBe(404);
    expect((await app.deploy(NEW, { updateProjectId: "../x" })).status).toBe(400);
    for (const world of [gone, unreadable, hosts]) expect(world.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });
});

const DB = { DATABASE_URL: "postgres://demo" };

describe("picking a site name", () => {
  it("answers a signed-in user, and refuses names that can't be an address", async () => {
    fakeHosts({ takenAddress: "" });
    const app = await startApp();
    const both = "frontend=1&backend=1";
    expect((await app.nameCheck(`name=my-notes&${both}`, "")).status).toBe(401);
    expect((await app.nameCheck(`name=evil.com/x&${both}`)).status).toBe(400);
    expect(await (await app.nameCheck(`name=my-notes&${both}`)).json()).toEqual({ free: true, addresses: ["my-notes.vercel.app", "my-notes-api.onrender.com"] });
  });

  it("creates the project under that name", async () => {
    const hosts = fakeHosts({ takenAddress: "" });
    const app = await startApp();
    app.upload(NEW, "my-app");
    const { status, data } = await app.deploy(NEW, { siteName: "my-notes", env: DB });
    expect(status).toBe(202);
    await app.finished(data.deploymentId!);
    expect(hosts.find("POST", /\/v1\/services$/)[0].body.name).toBe("my-notes-api");
  });

  it("stops before creating anything when the name is taken or not valid", async () => {
    const hosts = fakeHosts({ takenAddress: "my-notes-api" });
    const app = await startApp();
    app.upload(NEW, "my-app");
    expect(await app.deploy(NEW, { siteName: "my-notes", env: DB })).toMatchObject({ status: 409, data: { error: expect.stringContaining("my-notes-api.onrender.com") } });
    expect((await app.deploy(NEW, { siteName: "My Notes!" })).status).toBe(400);
    expect(hosts.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });

  it("is ignored for an update, which keeps its links", async () => {
    const hosts = fakeHosts({ takenAddress: "my-notes" });
    const app = await startApp();
    app.upload(NEW, "my-app");
    const { status } = await app.deploy(NEW, { siteName: "my-notes", updateProjectId: app.project.id });
    expect(status).toBe(202);
    await vi.waitFor(() => expect(hosts.find("POST", /\/v13\/deployments/)[0]?.body.name).toBe("my-app-f00d"));
  });
});
