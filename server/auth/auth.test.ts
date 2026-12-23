import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import session from "express-session";
import { afterEach, describe, expect, it } from "vitest";
import { createDeploymentStore } from "../deploy/records.js";
import { createDeployRouter } from "../deploy/routes.js";
import { createCorsMiddleware, type AuthMiddlewareOptions } from "./middleware.js";
import { createAuthRouter } from "./routes.js";
import type { AuthUser } from "./supabase.js";

const ALICE: AuthUser = {
  id: "usr-alice-1",
  email: "alice@example.com",
  name: "Alice",
  avatarUrl: null,
  providers: ["google"],
};

const BOB: AuthUser = {
  id: "usr-bob-2",
  email: "bob@example.com",
  name: "Bob",
  avatarUrl: null,
  providers: ["email"],
};

const servers: http.Server[] = [];
const tempDirs: string[] = [];

const makeVerifier = () => async (token: string): Promise<AuthUser | null> => {
  if (token === "alice-token") return ALICE;
  if (token === "bob-token") return BOB;
  return null;
};

async function startTestServer(options: {
  dataDir: string;
  auth?: AuthMiddlewareOptions;
  corsOrigins?: Set<string>;
  sessionHeaderHook?: express.RequestHandler;
}) {
  const store = createDeploymentStore(options.dataDir);
  const app = express();
  app.use(
    session({
      secret: "test-session-secret",
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: "lax" },
    }),
  );
  if (options.corsOrigins) app.use("/api", createCorsMiddleware(options.corsOrigins));
  if (options.sessionHeaderHook) app.use(options.sessionHeaderHook);
  app.use("/api", createAuthRouter(options.dataDir, options.auth));
  app.use("/api", createDeployRouter(options.dataDir, store, { auth: options.auth }));

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  servers.push(server);
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, store };
}

function seedProject(dataDir: string, projectId: string, ownerUserId?: string) {
  const dir = path.join(dataDir, "projects", projectId);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.html"), "<h1>Hi</h1>");
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({
      hash: "abc",
      name: "sample-site",
      withheldSecretFiles: [],
      ...(ownerUserId ? { ownerUserId } : {}),
    }),
  );
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Supabase authentication middleware", () => {
  it("returns 503 when Supabase auth is not configured on the server", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-auth-503-"));
    tempDirs.push(dataDir);
    const { base } = await startTestServer({
      dataDir,
      auth: { isConfigured: () => false },
    });

    const meRes = await fetch(`${base}/api/auth/me`);
    expect(meRes.status).toBe(503);

    const deployRes = await fetch(`${base}/api/projects/11111111-2222-3333-4444-555555555555/deploy`, {
      method: "POST",
    });
    expect(deployRes.status).toBe(503);
  });

  it("rejects missing, malformed, and invalid bearer tokens with 401", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-auth-401-"));
    tempDirs.push(dataDir);
    const { base } = await startTestServer({
      dataDir,
      auth: { verifyToken: makeVerifier() },
    });

    expect((await fetch(`${base}/api/auth/me`)).status).toBe(401);
    expect((await fetch(`${base}/api/auth/me`, { headers: { Authorization: "Basic abc" } })).status).toBe(401);
    expect((await fetch(`${base}/api/auth/me`, { headers: { Authorization: "Bearer bad" } })).status).toBe(401);

    const okRes = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: "Bearer alice-token" },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ user: ALICE });
  });

  it("protects deploy, deployment GET, and SSE stream routes and enforces user ownership", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-auth-deploy-"));
    tempDirs.push(dataDir);
    const projectId = "11111111-2222-3333-4444-555555555555";
    seedProject(dataDir, projectId, ALICE.id);

    const { base, store } = await startTestServer({
      dataDir,
      auth: { verifyToken: makeVerifier() },
    });

    const aliceDep = store.create(projectId, "alice-app", ALICE.id);
    store.finish(aliceDep.id, { status: "live", services: [] });
    const legacyDep = store.create(projectId, "legacy-no-owner");
    store.finish(legacyDep.id, { status: "live", services: [] });

    // Unauthenticated requests are rejected with 401.
    expect((await fetch(`${base}/api/projects/${projectId}/deploy`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/api/deployments/${aliceDep.id}`)).status).toBe(401);
    expect((await fetch(`${base}/api/deployments/${aliceDep.id}/stream`)).status).toBe(401);

    // Bob cannot read Alice's deployment or stream it.
    expect(
      (await fetch(`${base}/api/deployments/${aliceDep.id}`, { headers: { Authorization: "Bearer bob-token" } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${base}/api/deployments/${aliceDep.id}/stream`, { headers: { Authorization: "Bearer bob-token" } }))
        .status,
    ).toBe(403);

    // Neither Alice nor Bob can automatically view legacy deployments without a userId.
    expect(
      (await fetch(`${base}/api/deployments/${legacyDep.id}`, { headers: { Authorization: "Bearer alice-token" } }))
        .status,
    ).toBe(403);

    // Alice can read her own deployment and stream.
    const getOwn = await fetch(`${base}/api/deployments/${aliceDep.id}`, {
      headers: { Authorization: "Bearer alice-token" },
    });
    expect(getOwn.status).toBe(200);
    expect(((await getOwn.json()) as { userId: string }).userId).toBe(ALICE.id);

    const streamOwn = await fetch(`${base}/api/deployments/${aliceDep.id}/stream`, {
      headers: { Authorization: "Bearer alice-token" },
    });
    expect(streamOwn.status).toBe(200);
    expect(streamOwn.headers.get("content-type")).toContain("text/event-stream");
    expect(await streamOwn.text()).toContain("event: deploy_done");
  });

  it("never lets a user claim or deploy another session's project by ID alone", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-auth-claim-"));
    tempDirs.push(dataDir);
    const projectId = "22222222-2222-3333-4444-555555555555";
    seedProject(dataDir, projectId);

    const { base } = await startTestServer({
      dataDir,
      auth: { verifyToken: makeVerifier() },
      sessionHeaderHook: (req, _res, next) => {
        if (req.headers["x-uploaded-here"] === "yes") {
          req.session.uploadedProjectIds = [projectId];
        }
        next();
      },
    });

    // Without the uploading session cookie, claiming is forbidden.
    const stolenClaim = await fetch(`${base}/api/projects/${projectId}/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer bob-token" },
    });
    expect(stolenClaim.status).toBe(403);

    // From the uploading browser session, Alice can claim it.
    const aliceClaim = await fetch(`${base}/api/projects/${projectId}/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token", "x-uploaded-here": "yes" },
    });
    expect(aliceClaim.status).toBe(200);

    // Now even with the same session header, Bob cannot claim Alice's project.
    const bobClaimAfter = await fetch(`${base}/api/projects/${projectId}/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer bob-token", "x-uploaded-here": "yes" },
    });
    expect(bobClaimAfter.status).toBe(403);
  });

  it("rejects deploy if the connected Vercel OAuth session belongs to a different user", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-auth-vercel-bind-"));
    tempDirs.push(dataDir);
    const projectId = "33333333-2222-3333-4444-555555555555";
    seedProject(dataDir, projectId, BOB.id);

    const { base } = await startTestServer({
      dataDir,
      auth: { verifyToken: makeVerifier() },
      sessionHeaderHook: (req, _res, next) => {
        req.session.vercel = {
          sessionKey: "icfg_alice",
          accountName: "Alice Vercel",
          isTeam: false,
          teamId: null,
          installationId: "icfg_alice",
        };
        req.session.vercelOwnerUserId = ALICE.id;
        next();
      },
    });

    const res = await fetch(`${base}/api/projects/${projectId}/deploy`, {
      method: "POST",
      headers: {
        Authorization: "Bearer bob-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId: ALICE.id }), // Ignored; server uses verified Bob identity.
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("another signed-in user");
  });

  it("applies exact-origin CORS and handles OPTIONS preflight", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-auth-cors-"));
    tempDirs.push(dataDir);
    const { base } = await startTestServer({
      dataDir,
      auth: { verifyToken: makeVerifier() },
      corsOrigins: new Set(["https://app.example.com"]),
    });

    const allowedPreflight = await fetch(`${base}/api/auth/me`, {
      method: "OPTIONS",
      headers: { Origin: "https://app.example.com" },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(allowedPreflight.headers.get("access-control-allow-credentials")).toBe("true");

    const blockedRes = await fetch(`${base}/api/auth/me`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(blockedRes.status).toBe(401);
    expect(blockedRes.headers.get("access-control-allow-origin")).toBeNull();
  });
});
