import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import session from "express-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isDeleteConfirmationValid,
  verifyReauthUserMatch,
} from "../../client/src/lib/accountDeletion.js";
import type { HostingAccountsRepository } from "../db/hostingAccounts.js";
import { createMemoryOAuthNonceStore } from "../db/oauthNonces.js";
import type { DashboardRepository } from "../db/repository.js";
import { parseEncryptionKey } from "../deploy/crypto.js";
import { createIntegrationRouter, type IntegrationConfig } from "../deploy/integration.js";
import { createDeploymentStore } from "../deploy/records.js";
import { createDeployRouter } from "../deploy/routes.js";
import { FileEncryptedTokenStore } from "../deploy/tokenStore.js";
import { createHostingRouter } from "../hosting/routes.js";
import { createProjectsRouter } from "../projects/routes.js";
import { createAccountCleanupQueue } from "./cleanupQueue.js";
import { createUserDeletionCoordinator } from "./deletionLock.js";
import { createCorsMiddleware } from "./middleware.js";
import { createAuthRouter, type AdminDeleteUserResult } from "./routes.js";
import { REAUTH_MAX_AGE_SEC, verifyRecentReauth, type AuthUser } from "./supabase.js";

const ALICE: AuthUser = {
  id: "usr-alice-del",
  email: "alice@example.com",
  name: "Alice",
  avatarUrl: null,
  providers: ["google"],
};

const BOB: AuthUser = {
  id: "usr-bob-keep",
  email: "bob@example.com",
  name: "Bob",
  avatarUrl: null,
  providers: ["email"],
};

const encKey = parseEncryptionKey(crypto.randomBytes(32).toString("hex"));
const testConfig: IntegrationConfig = {
  clientId: "oac_del_test",
  clientSecret: "sec_del_test",
  slug: "oneclickdeploy",
  appUrl: "http://localhost:5173",
  cookieSecret: "cookie_secret_del_test",
  isProduction: false,
  allowPastedToken: false,
};

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function seedProject(dataDir: string, projectId: string, ownerUserId?: string) {
  const dir = path.join(dataDir, "projects", projectId);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.html"), "<h1>Hi</h1>");
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({
      hash: "h",
      name: "demo-site",
      withheldSecretFiles: [],
      ...(ownerUserId ? { ownerUserId } : {}),
    }),
  );
}

function makeFakeDashboardRepo(activeForAlice = false): DashboardRepository {
  return {
    isConfigured: () => true,
    async upsertProject() {
      throw new Error("unused");
    },
    async createDeploymentRows() {
      throw new Error("unused");
    },
    async updateComponentDeployment() {
      return null;
    },
    async getOverview() {
      throw new Error("unused");
    },
    async listProjects() {
      throw new Error("unused");
    },
    async getProjectDetails() {
      return null;
    },
    async getProjectDeployments() {
      return null;
    },
    async hasActiveOperationForUser(userId) {
      return userId === ALICE.id ? activeForAlice : false;
    },
  };
}

function makeFakeHostingRepo(sharedLegacyInstall = false): HostingAccountsRepository {
  return {
    isConfigured: () => true,
    async upsertConnectedAccount() {
      throw new Error("unused");
    },
    async listSafeAccounts() {
      return [];
    },
    async getSafeAccount() {
      return null;
    },
    async getDecryptedCredentials() {
      return null;
    },
    async updateTokens() {
      return null;
    },
    async markStatus() {
      return null;
    },
    async touchLastUsed() {},
    async disconnectAccount() {
      return null;
    },
    async withRefreshLock(_key, fn) {
      return fn();
    },
    async hasOtherUserWithInstallation() {
      return sharedLegacyInstall;
    },
  };
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("verifyRecentReauth (strict JWT amr verification)", () => {
  const nowSec = 1_750_000_000;

  it("accepts fresh oauth, otp, and email/otp amr timestamps within 5 minutes", () => {
    for (const method of ["oauth", "otp", "email/otp"]) {
      const token = makeFakeJwt({
        sub: ALICE.id,
        iat: nowSec - 10,
        amr: [{ method, timestamp: nowSec - 120 }],
      });
      const res = verifyRecentReauth(token, ALICE.id, nowSec);
      expect(res.recent).toBe(true);
      expect(res.method).toBe(method);
      expect(res.expiresInSec).toBe(REAUTH_MAX_AGE_SEC - 120);
    }
  });

  it("rejects missing, malformed, subject-mismatched, future, invalid, expired, and iat-only tokens", () => {
    expect(verifyRecentReauth("", ALICE.id, nowSec).reason).toBe("missing_token");
    expect(verifyRecentReauth("not-a-jwt", ALICE.id, nowSec).reason).toBe("malformed_token");
    expect(
      verifyRecentReauth(
        makeFakeJwt({ sub: BOB.id, amr: [{ method: "oauth", timestamp: nowSec - 5 }] }),
        ALICE.id,
        nowSec,
      ).reason,
    ).toBe("subject_mismatch");
    // Fresh iat alone MUST NOT count as reauthentication!
    expect(
      verifyRecentReauth(makeFakeJwt({ sub: ALICE.id, iat: nowSec - 1 }), ALICE.id, nowSec).reason,
    ).toBe("missing_amr");
    expect(
      verifyRecentReauth(
        makeFakeJwt({ sub: ALICE.id, iat: nowSec - 1, amr: [{ method: "oauth", timestamp: nowSec - 301 }] }),
        ALICE.id,
        nowSec,
      ).reason,
    ).toBe("expired");
    expect(
      verifyRecentReauth(
        makeFakeJwt({ sub: ALICE.id, amr: [{ method: "oauth", timestamp: nowSec + 30 }] }),
        ALICE.id,
        nowSec,
      ).reason,
    ).toBe("future_timestamp");
    expect(
      verifyRecentReauth(
        makeFakeJwt({ sub: ALICE.id, amr: [{ method: "otp", timestamp: "bad" }] }),
        ALICE.id,
        nowSec,
      ).reason,
    ).toBe("invalid_timestamp");
    expect(
      verifyRecentReauth(
        makeFakeJwt({ sub: ALICE.id, amr: [{ method: "refresh", timestamp: nowSec - 1 }] }),
        ALICE.id,
        nowSec,
      ).reason,
    ).toBe("missing_amr");
  });
});

describe("client account deletion helpers", () => {
  it("requires exact uppercase DELETE confirmation and blocks wrong-account Google reauth", () => {
    expect(isDeleteConfirmationValid("DELETE")).toBe(true);
    expect(isDeleteConfirmationValid("delete")).toBe(false);
    expect(isDeleteConfirmationValid(" DELETE")).toBe(false);
    expect(isDeleteConfirmationValid("")).toBe(false);

    const now = 1_000_000;
    expect(verifyReauthUserMatch({ expectedUserId: ALICE.id, startedAtMs: now - 10_000 }, ALICE.id, now).ok).toBe(true);
    const mismatch = verifyReauthUserMatch({ expectedUserId: ALICE.id, startedAtMs: now - 10_000 }, BOB.id, now);
    expect(mismatch.ok).toBe(false);
    expect(verifyReauthUserMatch(null, ALICE.id, now).ok).toBe(false);
    expect(verifyReauthUserMatch({ expectedUserId: ALICE.id, startedAtMs: now - 11 * 60_000 }, ALICE.id, now).ok).toBe(false);
    expect(verifyReauthUserMatch({ expectedUserId: ALICE.id, startedAtMs: now + 60_000 }, ALICE.id, now).ok).toBe(false);
  });
});

describe("DELETE /api/auth/account security, concurrency, cleanup, and recovery", () => {
  async function startFullApp(opts: {
    adminDeleteUser?: (userId: string) => Promise<AdminDeleteUserResult>;
    dashboardRepo?: DashboardRepository;
    hostingRepo?: HostingAccountsRepository;
    sharedCoordinator?: ReturnType<typeof createUserDeletionCoordinator>;
    dataDir?: string;
    tokenStore?: FileEncryptedTokenStore;
    deploymentStore?: ReturnType<typeof createDeploymentStore>;
    cleanupQueue?: ReturnType<typeof createAccountCleanupQueue>;
    deleteMax?: number;
  } = {}) {
    const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ocd-del-"));
    if (!opts.dataDir) tempDirs.push(dataDir);
    const coordinator = opts.sharedCoordinator ?? createUserDeletionCoordinator();
    const deploymentStore = opts.deploymentStore ?? createDeploymentStore(dataDir, coordinator);
    const tokenStore = opts.tokenStore ?? new FileEncryptedTokenStore(path.join(dataDir, "vercel-tokens.json"), encKey);
    const dashboardRepo = opts.dashboardRepo ?? makeFakeDashboardRepo(false);
    const hostingRepo = opts.hostingRepo ?? makeFakeHostingRepo(false);

    const nowSec = Math.floor(Date.now() / 1000);
    const aliceFresh = makeFakeJwt({ sub: ALICE.id, iat: nowSec, amr: [{ method: "oauth", timestamp: nowSec - 10 }] });
    const aliceStale = makeFakeJwt({ sub: ALICE.id, iat: nowSec, amr: [{ method: "oauth", timestamp: nowSec - 600 }] });
    const bobFresh = makeFakeJwt({ sub: BOB.id, iat: nowSec, amr: [{ method: "otp", timestamp: nowSec - 10 }] });

    const verifyToken = async (token: string): Promise<AuthUser | null> => {
      if (token === aliceFresh || token === aliceStale) return ALICE;
      if (token === bobFresh) return BOB;
      return null;
    };

    const app = express();
    app.use(
      session({
        secret: testConfig.cookieSecret,
        resave: false,
        saveUninitialized: false,
        cookie: { httpOnly: true, sameSite: "lax" },
      }),
    );
    app.use("/api", createCorsMiddleware(new Set(["https://app.example.com"])));
    // Test helper route to attach session state cleanly without altering production routes.
    app.post("/api/test-session", express.json(), (req, res) => {
      if (req.body.vercel) req.session.vercel = req.body.vercel;
      if (req.body.vercelOwnerUserId) req.session.vercelOwnerUserId = req.body.vercelOwnerUserId;
      if (req.body.uploadedProjectIds) req.session.uploadedProjectIds = req.body.uploadedProjectIds;
      req.session.save(() => res.json({ ok: true }));
    });
    app.use(
      "/api",
      createAuthRouter(
        dataDir,
        { verifyToken },
        {
          deploymentStore,
          tokenStore,
          hostingRepo,
          dashboardRepo,
          cleanupQueue: opts.cleanupQueue,
          coordinator,
          deleteRateLimit: { maxRequests: opts.deleteMax ?? 10, windowMs: 60_000 },
          adminDeleteUser: opts.adminDeleteUser ?? (async () => ({ outcome: "deleted" })),
        },
      ),
    );
    app.use(
      "/api",
      createDeployRouter(dataDir, deploymentStore, {
        tokenStore,
        hostingRepo,
        dashboardRepo,
        auth: { verifyToken },
        coordinator,
        getIntegrationConfig: () => testConfig,
      }),
    );
    app.use(
      "/api",
      createProjectsRouter({
        repo: dashboardRepo,
        hostingRepo,
        store: deploymentStore,
        auth: { verifyToken },
        coordinator,
        getIntegrationConfig: () => testConfig,
      }).router,
    );
    app.use(
      "/api",
      createHostingRouter({
        hostingRepo,
        tokenStore,
        auth: { verifyToken },
        coordinator,
        getIntegrationConfig: () => testConfig,
      }),
    );
    app.use(
      "/api",
      createIntegrationRouter({
        tokenStore,
        hostingRepo,
        nonceStore: createMemoryOAuthNonceStore(),
        coordinator,
        getConfig: () => testConfig,
        verifyToken,
      }),
    );

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return {
      base,
      dataDir,
      coordinator,
      deploymentStore,
      tokenStore,
      aliceFresh,
      aliceStale,
      bobFresh,
    };
  }

  it("enforces auth, exact DELETE confirmation, fresh amr, rate limiting, CORS DELETE, and /api/auth/me contract", async () => {
    const deletedIds: string[] = [];
    const { base, aliceFresh, aliceStale } = await startFullApp({
      deleteMax: 1,
      adminDeleteUser: async (uid) => {
        deletedIds.push(uid);
        return { outcome: "deleted" };
      },
    });

    // /api/auth/me response shape stays unchanged.
    const meRes = await originalFetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${aliceFresh}` },
    });
    expect(await meRes.json()).toEqual({ user: ALICE });

    // CORS preflight permits DELETE & PATCH for allowed origins only.
    const corsOk = await originalFetch(`${base}/api/auth/account`, {
      method: "OPTIONS",
      headers: { Origin: "https://app.example.com" },
    });
    expect(corsOk.status).toBe(204);
    expect(corsOk.headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(corsOk.headers.get("access-control-allow-methods")).toContain("PATCH");
    const corsBad = await originalFetch(`${base}/api/auth/account`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com" },
    });
    expect(corsBad.headers.get("access-control-allow-origin")).toBeNull();

    // Unauthenticated rejected with 401.
    expect((await originalFetch(`${base}/api/auth/account`, { method: "DELETE" })).status).toBe(401);
    expect((await originalFetch(`${base}/api/auth/reauth-status`)).status).toBe(401);

    // Separate reauth-status endpoint reports fresh vs stale accurately.
    expect(
      (await (await originalFetch(`${base}/api/auth/reauth-status`, { headers: { Authorization: `Bearer ${aliceStale}` } })).json()).recentReauth,
    ).toBe(false);
    expect(
      (await (await originalFetch(`${base}/api/auth/reauth-status`, { headers: { Authorization: `Bearer ${aliceFresh}` } })).json()).recentReauth,
    ).toBe(true);

    // Wrong/lowercase confirmation rejected with 400 (note: consumes rate limit slot on separate test below).
    const app2 = await startFullApp({
      adminDeleteUser: async (uid) => {
        deletedIds.push(uid);
        return { outcome: "deleted" };
      },
    });
    expect(
      (await originalFetch(`${app2.base}/api/auth/account`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${app2.aliceFresh}`, "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: "delete" }),
      })).status,
    ).toBe(400);

    // Stale amr (even with fresh iat!) rejected with 403 reauth_required.
    const staleRes = await originalFetch(`${app2.base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${app2.aliceStale}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(staleRes.status).toBe(403);
    expect((await staleRes.json()).code).toBe("reauth_required");

    // Rate limit returns 429 with Retry-After on second call.
    const first = await originalFetch(`${base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE", userId: BOB.id }), // Ignored!
    });
    expect(first.status).toBe(200);
    expect(deletedIds).toEqual([ALICE.id]);

    const second = await originalFetch(`${base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
  });

  it("blocks deletion during active DB or local deployments and blocks concurrent deploy/redeploy/sync/OAuth during deletion", async () => {
    const busyDb = await startFullApp({ dashboardRepo: makeFakeDashboardRepo(true) });
    const blockedDb = await originalFetch(`${busyDb.base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${busyDb.aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(blockedDb.status).toBe(409);

    const { base, dataDir, coordinator, deploymentStore, aliceFresh } = await startFullApp();
    const projectId = "11111111-2222-3333-4444-555555555555";
    seedProject(dataDir, projectId, ALICE.id);
    const running = deploymentStore.create(projectId, "running-site", ALICE.id);

    const blockedRun = await originalFetch(`${base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(blockedRun.status).toBe(409);
    deploymentStore.finish(running.id, { status: "live", services: [] });

    // Prepare OAuth state for Alice BEFORE deletion starts.
    const prep = await originalFetch(`${base}/api/auth/vercel/prepare`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceFresh}` },
    });
    const sessCookie = (prep.headers.get("set-cookie") ?? "").split(";")[0];
    const install = await originalFetch(`${base}/api/integrations/vercel/install`, {
      redirect: "manual",
      headers: { Cookie: sessCookie },
    });
    const state = new URL(install.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = (install.headers.get("set-cookie") ?? "").split(";")[0];

    // Hold account deletion lock for Alice.
    expect(coordinator.tryBeginAccountDeletion(ALICE.id)).toBe(true);

    // Concurrent deploy, hosting reconnect, project sync, and OAuth callback are ALL blocked with 409!
    expect(
      (await originalFetch(`${base}/api/projects/${projectId}/deploy`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceFresh}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })).status,
    ).toBe(409);
    expect(
      (await originalFetch(`${base}/api/hosting/accounts/vercel/reconnect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceFresh}` },
      })).status,
    ).toBe(409);
    expect(
      (await originalFetch(`${base}/api/dashboard/sync`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceFresh}` },
      })).status,
    ).toBe(409);

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: "vcp_race_tok", installation_id: "icfg_race" }), { status: 200 }),
    ) as unknown as typeof fetch;
    const cbRace = await originalFetch(
      `${base}/api/integrations/vercel/callback?code=c_race&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { Cookie: `${sessCookie}; ${stateCookie}` } },
    );
    expect(cbRace.status).toBe(409);
    expect((await cbRace.json()).code).toBe("account_deletion_in_progress");

    coordinator.abortAccountDeletion(ALICE.id);
  });

  it("isolates shared credentials, deletes only Alice's files/tokens, makes zero external API calls, and blocks post-delete worker writes", async () => {
    let externalProviderCalls = 0;
    const { base, dataDir, deploymentStore, tokenStore, aliceFresh } = await startFullApp({
      hostingRepo: makeFakeHostingRepo(true), // Legacy unowned key marked shared!
    });

    const aliceProj = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const bobProj = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    seedProject(dataDir, aliceProj, ALICE.id);
    seedProject(dataDir, bobProj, BOB.id);

    const aliceDep = deploymentStore.create(aliceProj, "alice-app", ALICE.id);
    deploymentStore.finish(aliceDep.id, { status: "live", services: [] });
    const bobDep = deploymentStore.create(bobProj, "bob-app", BOB.id);
    deploymentStore.finish(bobDep.id, { status: "live", services: [] });

    tokenStore.set("user:usr-alice-del:icfg_shared", {
      accessToken: "vcp_alice_tok_123456",
      installationId: "icfg_shared",
      teamId: null,
      expiresAt: null,
      ownerUserId: ALICE.id,
    });
    tokenStore.set("user:usr-bob-keep:icfg_shared", {
      accessToken: "vcp_bob_tok_123456",
      installationId: "icfg_shared",
      teamId: null,
      expiresAt: null,
      ownerUserId: BOB.id,
    });
    tokenStore.set("icfg_legacy_shared", {
      accessToken: "vcp_legacy_shared_tok",
      installationId: "icfg_legacy_shared",
      teamId: null,
      expiresAt: null,
    });

    const mark = await originalFetch(`${base}/api/test-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        vercel: { sessionKey: "icfg_legacy_shared", accountName: "Shared", isTeam: false, teamId: null, installationId: "icfg_legacy_shared" },
        vercelOwnerUserId: ALICE.id,
        uploadedProjectIds: [aliceProj],
      }),
    });
    const sessCookie = (mark.headers.get("set-cookie") ?? "").split(";")[0];

    globalThis.fetch = (async () => {
      externalProviderCalls += 1;
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const delRes = await originalFetch(`${base}/api/auth/account`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${aliceFresh}`,
        Cookie: sessCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ confirm: "DELETE", userId: BOB.id }),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, alreadyDeleted: false, cleanupPending: false });

    // Zero external Vercel/Render API calls.
    expect(externalProviderCalls).toBe(0);

    // Alice's local files & owned token removed; Bob's & shared legacy token preserved!
    expect(fs.existsSync(path.join(dataDir, "projects", aliceProj))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "projects", bobProj))).toBe(true);
    expect(deploymentStore.get(aliceDep.id)).toBeNull();
    expect(deploymentStore.get(bobDep.id)).not.toBeNull();
    expect(tokenStore.get("user:usr-alice-del:icfg_shared")).toBeUndefined();
    expect(tokenStore.get("user:usr-bob-keep:icfg_shared")?.accessToken).toBe("vcp_bob_tok_123456");
    expect(tokenStore.get("icfg_legacy_shared")?.accessToken).toBe("vcp_legacy_shared_tok");

    // Background worker trying to write after deletion CANNOT recreate Alice's file!
    deploymentStore.addEvent(aliceDep.id, { role: "frontend", platform: "vercel", stage: "live", status: "done", detail: "late" });
    deploymentStore.finish(aliceDep.id, { status: "live", services: [] });
    expect(() => deploymentStore.create(aliceProj, "ghost", ALICE.id)).toThrow();
    expect(deploymentStore.get(aliceDep.id)).toBeNull();
  });

  it("removes the saved fingerprints of Alice's projects on every page of her list, and keeps Bob's", async () => {
    const aliceIds = [
      "aaaaaaaa-0000-0000-0000-000000000001",
      "aaaaaaaa-0000-0000-0000-000000000002",
    ];
    const bobId = "bbbbbbbb-0000-0000-0000-000000000001";
    const dashboardRepo: DashboardRepository = {
      ...makeFakeDashboardRepo(false),
      async listProjects(userId, query) {
        const ids = userId === ALICE.id && query.lifecycle === "all" ? aliceIds : [];
        const page = query.page ?? 1;
        return { items: ids.slice(page - 1, page).map((id) => ({ id })) as never, total: ids.length, page, pageSize: 1, totalPages: ids.length };
      },
    };
    const { base, dataDir, aliceFresh } = await startFullApp({ dashboardRepo });
    const fileOf = (id: string) => path.join(dataDir, "fingerprints", `${id}.json`);
    fs.mkdirSync(path.join(dataDir, "fingerprints"), { recursive: true });
    for (const id of [...aliceIds, bobId]) fs.writeFileSync(fileOf(id), "[]");

    const res = await originalFetch(`${base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });

    expect(res.status).toBe(200);
    expect(aliceIds.some((id) => fs.existsSync(fileOf(id)))).toBe(false);
    expect(fs.existsSync(fileOf(bobId))).toBe(true);
  });

  it("frees the account again after a deploy request is refused, so it can still be deleted", async () => {
    const { base, dataDir, coordinator, aliceFresh } = await startFullApp();
    const projectId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaab";
    seedProject(dataDir, projectId, BOB.id);

    for (const id of [projectId, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaac"]) {
      const res = await originalFetch(`${base}/api/projects/${id}/deploy`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceFresh}`, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(coordinator.getActiveOperationCount(ALICE.id)).toBe(0);
  });

  it("preserves data on definitive/ambiguous Supabase failures and recovers pending local cleanup across restart without auth", async () => {
    // 1. Definitive failure leaves files intact and releases lock.
    const failApp = await startFullApp({
      adminDeleteUser: async () => ({ outcome: "failed", message: "Auth error" }),
    });
    const p1 = "12121212-1212-1212-1212-121212121212";
    seedProject(failApp.dataDir, p1, ALICE.id);
    const dep1 = failApp.deploymentStore.create(p1, "keep-me", ALICE.id);
    failApp.deploymentStore.finish(dep1.id, { status: "live", services: [] });

    const failRes = await originalFetch(`${failApp.base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${failApp.aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(failRes.status).toBe(502);
    expect(fs.existsSync(path.join(failApp.dataDir, "projects", p1))).toBe(true);
    expect(failApp.deploymentStore.get(dep1.id)).not.toBeNull();
    expect(failApp.coordinator.isUserDeleting(ALICE.id)).toBe(false);

    // 2. Ambiguous outcome preserves files, returns outcomeUnknown + protectionActive, and KEEPS deletion lock!
    const unkApp = await startFullApp({
      adminDeleteUser: async () => ({ outcome: "unknown", message: "Timeout checking status." }),
    });
    const p2 = "23232323-2323-2323-2323-232323232323";
    seedProject(unkApp.dataDir, p2, ALICE.id);
    const unkRes = await originalFetch(`${unkApp.base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${unkApp.aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(unkRes.status).toBe(502);
    const unkBody = (await unkRes.json()) as { outcomeUnknown?: boolean; protectionActive?: boolean; code?: string };
    expect(unkBody.outcomeUnknown).toBe(true);
    expect(unkBody.protectionActive).toBe(true);
    expect(unkBody.code).toBe("deletion_outcome_unknown");
    expect(unkApp.coordinator.isUserDeleting(ALICE.id)).toBe(true);
    expect(fs.existsSync(path.join(unkApp.dataDir, "projects", p2))).toBe(true);
    // Subsequent operations stay blocked while outcome is unknown!
    expect(
      (await originalFetch(`${unkApp.base}/api/dashboard/sync`, {
        method: "POST",
        headers: { Authorization: `Bearer ${unkApp.aliceFresh}` },
      })).status,
    ).toBe(409);

    // 3. Cleanup failure writes durable recovery queue (zero plaintext tokens),
    //    reports cleanupPending honestly, and recovers after simulated restart!
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-rec-"));
    tempDirs.push(dataDir);
    const coord1 = createUserDeletionCoordinator();
    const realStore1 = createDeploymentStore(dataDir, coord1);
    const flakyStore = {
      ...realStore1,
      deleteByUserId: () => ({ deleted: 0, errors: ["Disk temporarily busy"] }),
    };
    const tokStore1 = new FileEncryptedTokenStore(path.join(dataDir, "vercel-tokens.json"), encKey);
    tokStore1.set("user:usr-alice-del:icfg_1", {
      accessToken: "vcp_never_persist_plaintext",
      installationId: "icfg_1",
      teamId: null,
      expiresAt: null,
      ownerUserId: ALICE.id,
    });

    const p3 = "34343434-3434-3434-3434-343434343434";
    seedProject(dataDir, p3, ALICE.id);
    const dep3 = realStore1.create(p3, "leftover", ALICE.id);
    realStore1.finish(dep3.id, { status: "live", services: [] });

    const recApp = await startFullApp({
      dataDir,
      sharedCoordinator: coord1,
      deploymentStore: flakyStore,
      tokenStore: tokStore1,
      adminDeleteUser: async () => ({ outcome: "already_deleted" }),
    });

    const pendingRes = await originalFetch(`${recApp.base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${recApp.aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as {
      ok: boolean;
      alreadyDeleted: boolean;
      cleanupPending: boolean;
      cleanupWarning?: string;
    };
    expect(pendingBody.ok).toBe(true);
    expect(pendingBody.alreadyDeleted).toBe(true);
    expect(pendingBody.cleanupPending).toBe(true);
    expect(pendingBody.cleanupWarning).toBeTruthy();

    const queueFile = path.join(dataDir, "pending-account-cleanups.json");
    expect(fs.existsSync(queueFile)).toBe(true);
    const rawQueue = fs.readFileSync(queueFile, "utf8");
    expect(rawQueue).not.toContain("vcp_never_persist_plaintext");

    // Simulate server restart with brand-new instances and no user token!
    const coord2 = createUserDeletionCoordinator();
    const store2 = createDeploymentStore(dataDir, coord2);
    const tokStore2 = new FileEncryptedTokenStore(path.join(dataDir, "vercel-tokens.json"), encKey);
    const queue2 = createAccountCleanupQueue({
      dataDir,
      deploymentStore: store2,
      tokenStore: tokStore2,
      coordinator: coord2,
    });
    const recovered = await queue2.processAll();
    expect(recovered).toEqual({ processed: 1, pending: 0 });
    expect(coord2.isUserDeleted(ALICE.id)).toBe(true);
    expect(store2.get(dep3.id)).toBeNull();
    expect(fs.existsSync(path.join(dataDir, "projects", p3))).toBe(false);
    expect(tokStore2.get("user:usr-alice-del:icfg_1")).toBeUndefined();
    expect(fs.existsSync(queueFile)).toBe(false);
  });

  it("H1/H2/H4: aborts on intent write failure, reconciles pending/unknown across restart, retries cleanup, and blocks stale browser sessions", async () => {
    // 1. Failure to persist deletion intent MUST abort BEFORE calling adminDeleteUser.
    let adminCalls = 0;
    const intentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-intent-"));
    tempDirs.push(intentDir);
    const intentCoord = createUserDeletionCoordinator();
    const brokenQueue = createAccountCleanupQueue({
      dataDir: intentDir,
      coordinator: intentCoord,
      persistFile: () => {
        throw new Error("Disk read-only");
      },
    });
    const intentApp = await startFullApp({
      dataDir: intentDir,
      sharedCoordinator: intentCoord,
      cleanupQueue: brokenQueue,
      adminDeleteUser: async () => {
        adminCalls += 1;
        return { outcome: "deleted" };
      },
    });
    const pIntent = "45454545-4545-4545-4545-454545454545";
    seedProject(intentDir, pIntent, ALICE.id);
    const intentRes = await originalFetch(`${intentApp.base}/api/auth/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${intentApp.aliceFresh}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(intentRes.status).toBe(503);
    expect((await intentRes.json()).code).toBe("intent_persistence_failed");
    expect(adminCalls).toBe(0);
    expect(intentCoord.isUserDeleting(ALICE.id)).toBe(false);
    expect(fs.existsSync(path.join(intentDir, "projects", pIntent))).toBe(true);

    // 2. Crash after durable pending intent BEFORE Auth deletion:
    //    restart restores protection synchronously, then reconciliation sees user still exists
    //    -> removes intent, releases lock (no lockout!), preserves local files.
    const crashBeforeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-cb-"));
    tempDirs.push(crashBeforeDir);
    const pBefore = "56565656-5656-5656-5656-565656565656";
    seedProject(crashBeforeDir, pBefore, ALICE.id);
    createAccountCleanupQueue({ dataDir: crashBeforeDir }).enqueue({
      userId: ALICE.id,
      state: "pending",
      tokenStoreKeys: [],
      uploadedProjectIds: [pBefore],
    });
    const coordBefore = createUserDeletionCoordinator();
    const queueBefore = createAccountCleanupQueue({
      dataDir: crashBeforeDir,
      coordinator: coordBefore,
      checkUserExists: async () => "exists",
    });
    const recBefore = await queueBefore.processOne(ALICE.id);
    expect(recBefore).toEqual({ completed: true, outcome: "restored_existing" });
    expect(coordBefore.isUserDeletingOrDeleted(ALICE.id)).toBe(false);
    expect(fs.existsSync(path.join(crashBeforeDir, "projects", pBefore))).toBe(true);
    expect(queueBefore.list()).toHaveLength(0);

    // 3. Crash after successful Auth deletion (still state=pending on disk) BEFORE local cleanup:
    //    reconciliation sees absent -> transitions to cleanup_pending, deletes files, clears record.
    const crashAfterDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-ca-"));
    tempDirs.push(crashAfterDir);
    const pAfter = "67676767-6767-6767-6767-676767676767";
    seedProject(crashAfterDir, pAfter, ALICE.id);
    createAccountCleanupQueue({ dataDir: crashAfterDir }).enqueue({
      userId: ALICE.id,
      state: "pending",
      tokenStoreKeys: [],
      uploadedProjectIds: [pAfter],
    });
    const coordAfter = createUserDeletionCoordinator();
    const storeAfter = createDeploymentStore(crashAfterDir, coordAfter);
    const queueAfter = createAccountCleanupQueue({
      dataDir: crashAfterDir,
      deploymentStore: storeAfter,
      coordinator: coordAfter,
      checkUserExists: async () => "absent",
    });
    const recAfter = await queueAfter.processOne(ALICE.id);
    expect(recAfter).toEqual({ completed: true, outcome: "cleaned" });
    expect(coordAfter.isUserDeleted(ALICE.id)).toBe(true);
    expect(fs.existsSync(path.join(crashAfterDir, "projects", pAfter))).toBe(false);
    expect(queueAfter.list()).toHaveLength(0);

    // 4. outcome_unknown after restart keeps protection active when Auth is still unreachable,
    //    NEVER deletes local files on a network error, and reconciles cleanly once Auth responds.
    const unkDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-unk-"));
    tempDirs.push(unkDir);
    const pUnk = "78787878-7878-7878-7878-787878787878";
    seedProject(unkDir, pUnk, ALICE.id);
    createAccountCleanupQueue({ dataDir: unkDir }).enqueue({
      userId: ALICE.id,
      state: "outcome_unknown",
      tokenStoreKeys: [],
      uploadedProjectIds: [pUnk],
    });
    let authStatus: "unknown" | "exists" = "unknown";
    const coordUnk = createUserDeletionCoordinator();
    const queueUnk = createAccountCleanupQueue({
      dataDir: unkDir,
      coordinator: coordUnk,
      checkUserExists: async () => authStatus,
    });
    // start() restores lock synchronously BEFORE any async reconciliation completes.
    const stopUnk = queueUnk.start(60_000);
    expect(coordUnk.isUserDeleting(ALICE.id)).toBe(true);
    stopUnk();

    const stillUnk = await queueUnk.processOne(ALICE.id);
    expect(stillUnk.completed).toBe(false);
    expect(stillUnk.outcome).toBe("still_unknown");
    expect(coordUnk.isUserDeleting(ALICE.id)).toBe(true);
    expect(fs.existsSync(path.join(unkDir, "projects", pUnk))).toBe(true);

    // Once Auth recovers and confirms user still exists, protection is released without deleting data.
    authStatus = "exists";
    const resolved = await queueUnk.processOne(ALICE.id);
    expect(resolved).toEqual({ completed: true, outcome: "restored_existing" });
    expect(coordUnk.isUserDeletingOrDeleted(ALICE.id)).toBe(false);
    expect(fs.existsSync(path.join(unkDir, "projects", pUnk))).toBe(true);

    // 5. Repeated cleanup failures increment attempts and clear cleanly on eventual success.
    const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-retry-"));
    tempDirs.push(retryDir);
    const retryCoord = createUserDeletionCoordinator();
    let failCount = 2;
    const retryStore = {
      ...createDeploymentStore(retryDir, retryCoord),
      deleteByUserId: () => {
        if (failCount-- > 0) return { deleted: 0, errors: ["EBUSY"] };
        return { deleted: 0, errors: [] };
      },
    };
    const retryQueue = createAccountCleanupQueue({
      dataDir: retryDir,
      deploymentStore: retryStore,
      coordinator: retryCoord,
    });
    retryQueue.enqueue({ userId: ALICE.id, state: "cleanup_pending", tokenStoreKeys: [], uploadedProjectIds: [] });
    expect((await retryQueue.processOne(ALICE.id)).completed).toBe(false);
    expect(retryQueue.list()[0].attempts).toBe(1);
    expect((await retryQueue.processOne(ALICE.id)).completed).toBe(false);
    expect(retryQueue.list()[0].attempts).toBe(2);
    expect((await retryQueue.processOne(ALICE.id)).completed).toBe(true);
    expect(retryQueue.list()).toHaveLength(0);

    // 6. Existing old browser session cookie cannot expose/reuse residual hosting credentials after deletion.
    const sessApp = await startFullApp();
    sessApp.tokenStore.set("user:usr-alice-del:icfg_old", {
      accessToken: "vcp_old_browser_tok",
      installationId: "icfg_old",
      teamId: null,
      expiresAt: null,
      ownerUserId: ALICE.id,
    });
    const oldSessionRes = await originalFetch(`${sessApp.base}/api/test-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        vercel: { sessionKey: "user:usr-alice-del:icfg_old", accountName: "Alice Old", isTeam: false, teamId: null, installationId: "icfg_old" },
        vercelOwnerUserId: ALICE.id,
      }),
    });
    const oldCookie = (oldSessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    // Simulate Alice deleting account from another browser session.
    sessApp.coordinator.markUserDeleted(ALICE.id);
    const oldMe = await originalFetch(`${sessApp.base}/api/me`, { headers: { Cookie: oldCookie } });
    expect((await oldMe.json()).connected).toBe(false);
    // Also Bob logging in on that same browser cannot see Alice's residual session.
    const bobOldMe = await originalFetch(`${sessApp.base}/api/me`, {
      headers: { Cookie: oldCookie, Authorization: `Bearer ${sessApp.bobFresh}` },
    });
    expect((await bobOldMe.json()).connected).toBe(false);
  });
});
