import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import session from "express-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactSecrets } from "../analyzer/redact.js";
import { createAuthRouter } from "../auth/routes.js";
import type { AuthUser } from "../auth/supabase.js";
import type {
  HostingAccountStatus,
  HostingAccountsRepository,
  HostingProvider,
  SafeHostingAccount,
} from "../db/hostingAccounts.js";
import { createMemoryOAuthNonceStore } from "../db/oauthNonces.js";
import { sanitizeErrorSummary } from "../db/status.js";
import { decryptString, encryptString, parseEncryptionKey } from "../deploy/crypto.js";
import { createIntegrationRouter, type IntegrationConfig } from "../deploy/integration.js";
import { diagnoseFailure } from "../deploy/logs/diagnose.js";
import { createDeploymentStore } from "../deploy/records.js";
import { createDeployRouter } from "../deploy/routes.js";
import { EncryptedTokenStore } from "../deploy/tokenStore.js";
import { resolvePersistentVercelAuth, resolveVercelAuthForUser } from "../deploy/vercelAuth.js";
import { createHostingRouter } from "./routes.js";

const ALICE: AuthUser = { id: "usr-alice", email: "alice@example.com", name: "Alice", avatarUrl: null, providers: ["google"] };
const BOB: AuthUser = { id: "usr-bob", email: "bob@example.com", name: "Bob", avatarUrl: null, providers: ["email"] };
const verifyToken = async (token: string): Promise<AuthUser | null> => {
  if (token === "alice") return ALICE;
  if (token === "bob") return BOB;
  return null;
};

const testKeyHex = crypto.randomBytes(32).toString("hex");
const encKey = parseEncryptionKey(testKeyHex);
const testConfig: IntegrationConfig = {
  clientId: "oac_test",
  clientSecret: "sec_test",
  slug: "oneclickdeploy",
  appUrl: "http://localhost:5173",
  cookieSecret: "cookie_secret_test",
  isProduction: false,
  allowPastedToken: false,
};

type MemoryHostingRow = SafeHostingAccount & {
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
};

function createMemoryHostingRepo(configured = true): HostingAccountsRepository & {
  rows: MemoryHostingRow[];
} {
  const rows: MemoryHostingRow[] = [];
  const locks = new Map<string, Promise<unknown>>();

  const toSafe = (row: MemoryHostingRow): SafeHostingAccount => {
    const { encryptedAccessToken: _a, encryptedRefreshToken: _r, ...safe } = row;
    return { ...safe };
  };

  return {
    rows,
    isConfigured: () => configured,

    async upsertConnectedAccount(input) {
      const now = new Date().toISOString();
      const existing = rows.find((r) => r.userId === input.userId && r.provider === input.provider);
      const encryptedAccessToken = encryptString(input.accessToken, encKey);
      const encryptedRefreshToken = input.refreshToken ? encryptString(input.refreshToken, encKey) : null;
      if (existing) {
        Object.assign(existing, {
          providerAccountId: input.providerAccountId,
          accountName: input.accountName,
          installationId: input.installationId,
          teamId: input.teamId,
          isTeam: input.isTeam,
          encryptedAccessToken,
          encryptedRefreshToken,
          tokenExpiresAt: input.tokenExpiresAt !== null ? new Date(input.tokenExpiresAt).toISOString() : null,
          status: "connected" as HostingAccountStatus,
          lastError: null,
          connectedAt: now,
          disconnectedAt: null,
          updatedAt: now,
        });
        return toSafe(existing);
      }
      const created: MemoryHostingRow = {
        id: crypto.randomUUID(),
        userId: input.userId,
        provider: input.provider,
        providerAccountId: input.providerAccountId,
        accountName: input.accountName,
        installationId: input.installationId,
        teamId: input.teamId,
        isTeam: input.isTeam,
        encryptedAccessToken,
        encryptedRefreshToken,
        tokenExpiresAt: input.tokenExpiresAt !== null ? new Date(input.tokenExpiresAt).toISOString() : null,
        status: "connected",
        lastError: null,
        connectedAt: now,
        disconnectedAt: null,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(created);
      return toSafe(created);
    },

    async listSafeAccounts(userId) {
      return rows.filter((r) => r.userId === userId).map(toSafe);
    },

    async getSafeAccount(userId, provider: HostingProvider) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      return found ? toSafe(found) : null;
    },

    async getDecryptedCredentials(userId, provider) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (!found || found.status !== "connected" || !found.encryptedAccessToken) return null;
      try {
        return {
          account: toSafe(found),
          accessToken: decryptString(found.encryptedAccessToken, encKey),
          refreshToken: found.encryptedRefreshToken ? decryptString(found.encryptedRefreshToken, encKey) : null,
        };
      } catch {
        await this.markStatus(userId, provider, "invalid", "Stored credentials could not be verified.");
        return null;
      }
    },

    async updateTokens(userId, provider, tokens) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (!found) return null;
      found.encryptedAccessToken = encryptString(tokens.accessToken, encKey);
      if (tokens.refreshToken !== undefined) {
        found.encryptedRefreshToken = tokens.refreshToken ? encryptString(tokens.refreshToken, encKey) : null;
      }
      found.tokenExpiresAt = tokens.tokenExpiresAt !== null ? new Date(tokens.tokenExpiresAt).toISOString() : null;
      found.status = "connected";
      found.lastError = null;
      found.updatedAt = new Date().toISOString();
      return toSafe(found);
    },

    async markStatus(userId, provider, status, lastError = null) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (!found) return null;
      found.status = status;
      found.lastError = lastError ? sanitizeErrorSummary(lastError) : null;
      if (status === "disconnected" || status === "invalid") {
        found.encryptedAccessToken = null;
        found.encryptedRefreshToken = null;
        found.tokenExpiresAt = null;
      }
      if (status === "disconnected") found.disconnectedAt = new Date().toISOString();
      found.updatedAt = new Date().toISOString();
      return toSafe(found);
    },

    async touchLastUsed(userId, provider) {
      const found = rows.find((r) => r.userId === userId && r.provider === provider);
      if (found) found.lastUsedAt = new Date().toISOString();
    },

    async disconnectAccount(userId, provider) {
      return this.markStatus(userId, provider, "disconnected", null);
    },

    async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(key) ?? Promise.resolve();
      const next = prev.then(() => fn(), () => fn());
      locks.set(key, next);
      try {
        return await next;
      } finally {
        if (locks.get(key) === next) locks.delete(key);
      }
    },
  };
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

async function startApp(
  hostingRepo: HostingAccountsRepository,
  dataDir: string,
  fetchImpl?: typeof fetch,
  config: IntegrationConfig = testConfig,
) {
  const tokenStore = new EncryptedTokenStore(encKey);
  const store = createDeploymentStore(dataDir);
  const app = express();
  app.use(
    session({
      secret: testConfig.cookieSecret,
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: "lax" },
    }),
  );
  app.use("/api", createAuthRouter(dataDir, { verifyToken }));
  app.use(
    "/api",
    createHostingRouter({
      hostingRepo,
      tokenStore,
      auth: { verifyToken },
      getIntegrationConfig: () => config,
      fetchImpl,
    }),
  );
  app.use(
    "/api",
    createIntegrationRouter({
      tokenStore,
      hostingRepo,
      nonceStore: createMemoryOAuthNonceStore(),
      getConfig: () => config,
      verifyToken,
    }),
  );
  app.use(
    "/api",
    createDeployRouter(dataDir, store, {
      tokenStore,
      hostingRepo,
      auth: { verifyToken },
      getIntegrationConfig: () => config,
    }),
  );

  const server = await new Promise<http.Server>((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, store };
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 3A hosting_accounts SQL migration", () => {
  it("enables RLS, denies all direct browser access, and avoids destructive DDL", () => {
    const sqlPath = path.resolve(import.meta.dirname, "../../supabase/migrations/002_phase3_hosting_accounts.sql");
    const sql = fs.readFileSync(sqlPath, "utf8").toLowerCase();

    expect(sql).toContain("alter table public.hosting_accounts enable row level security;");
    expect(sql).toContain("revoke all on table public.hosting_accounts from public, anon, authenticated;");
    expect(sql).toContain("grant all on table public.hosting_accounts to service_role;");
    expect(sql).not.toMatch(/grant\s+(all|select|insert|update|delete)[^;]*\bto\s+(anon|authenticated|public)\b/);
    expect(sql).not.toContain("drop table");
    expect(sql).not.toContain("truncate ");
    expect(sql).toContain("unique (user_id, provider)");
    expect(sql).toContain("'vercel', 'render'");
  });
});

describe("OAuth ownership, replay protection, persistence across logout/restart, and isolation", () => {
  it("binds state to user, blocks replay and cross-user callback, persists across logout and restart", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-p3a-"));
    tempDirs.push(dataDir);
    const hostingRepo = createMemoryHostingRepo();
    const { base } = await startApp(hostingRepo, dataDir);

    // 1. Alice prepares OAuth redirect and starts install.
    const prep = await originalFetch(`${base}/api/auth/vercel/prepare`, {
      method: "POST",
      headers: { Authorization: "Bearer alice" },
    });
    expect(prep.status).toBe(200);
    const aliceSessionCookie = (prep.headers.get("set-cookie") ?? "").split(";")[0];

    const install = await originalFetch(`${base}/api/integrations/vercel/install`, {
      redirect: "manual",
      headers: { Cookie: aliceSessionCookie },
    });
    const state = new URL(install.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = (install.headers.get("set-cookie") ?? "").split(";")[0];

    // 2. Cross-user callback (Bob's session using Alice's state cookie) is rejected with 403.
    const bobPrep = await originalFetch(`${base}/api/auth/vercel/prepare`, {
      method: "POST",
      headers: { Authorization: "Bearer bob" },
    });
    const bobSessionCookie = (bobPrep.headers.get("set-cookie") ?? "").split(";")[0];
    const crossUser = await originalFetch(
      `${base}/api/integrations/vercel/callback?code=c1&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { Cookie: `${bobSessionCookie}; ${stateCookie}` } },
    );
    expect(crossUser.status).toBe(403);

    // 3. Legitimate Alice callback succeeds and encrypts token in hostingRepo.
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "vcp_alice_oauth_secret_token_1234",
            installation_id: "icfg_alice_1",
            user_id: "vercel_usr_1",
            team_id: "team_alice",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ name: "Alice Team" }), { status: 200 }),
      ) as unknown as typeof fetch;

    const okCb = await originalFetch(
      `${base}/api/integrations/vercel/callback?code=c1&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { Cookie: `${aliceSessionCookie}; ${stateCookie}` } },
    );
    expect(okCb.status).toBe(302);
    expect(hostingRepo.rows).toHaveLength(1);
    expect(hostingRepo.rows[0].encryptedAccessToken).not.toContain("vcp_alice_oauth_secret_token_1234");
    expect(hostingRepo.rows[0].status).toBe("connected");

    // 4. Replaying the same OAuth state + cookie is rejected with 400.
    const replay = await originalFetch(
      `${base}/api/integrations/vercel/callback?code=c1&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { Cookie: `${aliceSessionCookie}; ${stateCookie}` } },
    );
    expect(replay.status).toBe(400);

    // 5. Safe accounts API never returns encrypted or plaintext tokens, and isolates Bob.
    const aliceAccountsRes = await originalFetch(`${base}/api/hosting/accounts`, {
      headers: { Authorization: "Bearer alice" },
    });
    const aliceAccountsText = await aliceAccountsRes.text();
    expect(aliceAccountsRes.status).toBe(200);
    expect(aliceAccountsText).not.toContain("vcp_alice_oauth_secret_token_1234");
    expect(aliceAccountsText).not.toContain("encryptedAccessToken");
    expect(aliceAccountsText).not.toContain("encrypted_access_token");
    expect(JSON.parse(aliceAccountsText).accounts[0]).toMatchObject({
      provider: "vercel",
      accountName: "Alice Team",
      status: "connected",
      isTeam: true,
    });

    const bobAccountsRes = await originalFetch(`${base}/api/hosting/accounts`, {
      headers: { Authorization: "Bearer bob" },
    });
    expect((await bobAccountsRes.json()).accounts).toEqual([]);

    // 6. Logout clears local session access, NOT the saved hosting connection.
    const logoutRes = await originalFetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: aliceSessionCookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(hostingRepo.rows[0].status).toBe("connected");

    // 7. Simulated server restart (brand new app instance sharing hostingRepo): Alice is still connected!
    const { base: restartedBase } = await startApp(hostingRepo, dataDir);
    const aliceMeAfterRestart = await originalFetch(`${restartedBase}/api/me`, {
      headers: { Authorization: "Bearer alice" },
    });
    expect(await aliceMeAfterRestart.json()).toMatchObject({
      connected: true,
      accountName: "Alice Team",
      status: "connected",
    });

    // Bob is still disconnected even if ALLOW_DEV_VERCEL_TOKEN=true!
    vi.stubEnv("ALLOW_DEV_VERCEL_TOKEN", "true");
    vi.stubEnv("VERCEL_TOKEN", "vcp_shared_server_token_9999");
    const bobMe = await originalFetch(`${restartedBase}/api/me`, {
      headers: { Authorization: "Bearer bob" },
    });
    expect(await bobMe.json()).toMatchObject({ connected: false, status: "disconnected" });

    const bobAuth = await resolveVercelAuthForUser(
      {} as express.Request,
      BOB.id,
      new EncryptedTokenStore(encKey),
      hostingRepo,
      testConfig,
    );
    expect(bobAuth.auth).toBeNull();
  });

  it("saves a pasted token to the signed-in user's account, so deploys use it", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-paste-"));
    tempDirs.push(dataDir);
    const hostingRepo = createMemoryHostingRepo();
    const { base } = await startApp(hostingRepo, dataDir, undefined, { ...testConfig, allowPastedToken: true });
    const paste = (token: string) =>
      originalFetch(`${base}/api/integrations/vercel/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer alice" },
        body: JSON.stringify({ token }),
      });

    // Vercel refuses the token: nothing is saved.
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 403 })) as unknown as typeof fetch;
    expect((await paste("vcp_wrong_token_1234")).status).toBe(400);
    expect(hostingRepo.rows).toHaveLength(0);

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ user: { id: "v_alice", name: "Alice Vercel" } }), { status: 200 }),
    ) as unknown as typeof fetch;
    expect((await paste("vcp_pasted_token_1234")).status).toBe(200);
    expect(JSON.stringify(hostingRepo.rows)).not.toContain("vcp_pasted_token_1234");

    const authFor = (userId: string) =>
      resolveVercelAuthForUser({} as express.Request, userId, new EncryptedTokenStore(encKey), hostingRepo, testConfig);
    expect((await authFor(ALICE.id)).auth).toMatchObject({ token: "vcp_pasted_token_1234", ownedByServer: false });
    expect((await authFor(BOB.id)).auth).toBeNull();

    // Logging out of Vercel stops deploys from using it.
    const logout = await originalFetch(`${base}/api/integrations/vercel/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer alice" },
      body: JSON.stringify({ revokeAtProvider: false }),
    });
    expect(logout.status).toBe(200);
    expect((await authFor(ALICE.id)).auth).toBeNull();
  });

  it("never tells a signed-out visitor that the server's own Vercel account is ready", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-anon-"));
    tempDirs.push(dataDir);
    vi.stubEnv("ALLOW_DEV_VERCEL_TOKEN", "true");
    vi.stubEnv("VERCEL_TOKEN", "vcp_shared_server_token_9999");
    const { base } = await startApp(createMemoryHostingRepo(), dataDir);
    expect(await (await originalFetch(`${base}/api/me`)).json()).toMatchObject({ connected: false });
  });

  it("distinguishes local disconnect from provider-side revocation", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-p3a-disc-"));
    tempDirs.push(dataDir);
    const hostingRepo = createMemoryHostingRepo();
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "v_usr_1",
      accountName: "Alice Team",
      installationId: "icfg_123",
      teamId: "team_1",
      isTeam: true,
      accessToken: "vcp_secret_disc_token_1234",
      tokenExpiresAt: null,
    });

    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const { base } = await startApp(hostingRepo, dataDir, fetchMock as unknown as typeof fetch);

    // Local disconnect does NOT call Vercel DELETE.
    const localDisc = await originalFetch(`${base}/api/hosting/accounts/vercel/disconnect`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ revokeAtProvider: false }),
    });
    expect(localDisc.status).toBe(200);
    expect(await localDisc.json()).toMatchObject({ ok: true, localDisconnected: true, providerRevoked: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hostingRepo.rows[0].status).toBe("disconnected");
    expect(hostingRepo.rows[0].encryptedAccessToken).toBeNull();

    // Reconnect and revoke at provider -> calls DELETE /v1/integrations/configuration/icfg_123?teamId=team_1.
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "v_usr_1",
      accountName: "Alice Team",
      installationId: "icfg_123",
      teamId: "team_1",
      isTeam: true,
      accessToken: "vcp_secret_disc_token_5678",
      tokenExpiresAt: null,
    });
    const revokeDisc = await originalFetch(`${base}/api/hosting/accounts/vercel/disconnect`, {
      method: "POST",
      headers: { Authorization: "Bearer alice", "Content-Type": "application/json" },
      body: JSON.stringify({ revokeAtProvider: true }),
    });
    expect(revokeDisc.status).toBe(200);
    expect(await revokeDisc.json()).toMatchObject({ ok: true, localDisconnected: true, providerRevoked: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.vercel.com/v1/integrations/configuration/icfg_123?teamId=team_1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("handles tampered ciphertext and expired token refresh failures gracefully", async () => {
    const hostingRepo = createMemoryHostingRepo();
    await hostingRepo.upsertConnectedAccount({
      userId: ALICE.id,
      provider: "vercel",
      providerAccountId: "v_usr_1",
      accountName: "Alice",
      installationId: "icfg_exp",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_old_expired_token_1234",
      tokenExpiresAt: Date.now() - 10_000,
    });

    // Failed refresh marks account expired with reconnect guidance.
    const failFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 401 }));
    const res = await resolvePersistentVercelAuth(ALICE.id, hostingRepo, testConfig, failFetch as unknown as typeof fetch);
    expect(res.auth).toBeNull();
    expect(res.status).toBe("expired");
    expect(res.error).toMatch(/reconnect/i);
    expect(hostingRepo.rows[0].status).toBe("expired");

    // Tampered ciphertext marks account invalid and clears stored token.
    await hostingRepo.upsertConnectedAccount({
      userId: BOB.id,
      provider: "vercel",
      providerAccountId: "v_usr_2",
      accountName: "Bob",
      installationId: "icfg_bob",
      teamId: null,
      isTeam: false,
      accessToken: "vcp_bob_token_12345678",
      tokenExpiresAt: null,
    });
    const bobRow = hostingRepo.rows.find((r) => r.userId === BOB.id)!;
    bobRow.encryptedAccessToken = `${bobRow.encryptedAccessToken!.slice(0, -4)}AAAA`;

    const bobRes = await resolvePersistentVercelAuth(BOB.id, hostingRepo, testConfig);
    expect(bobRes.auth).toBeNull();
    expect(bobRes.status).toBe("invalid");
    expect(bobRow.status).toBe("invalid");
    expect(bobRow.encryptedAccessToken).toBeNull();
  });
});

describe("Secret redaction audit fixes", () => {
  it("redacts Vercel, Render, Supabase, Bearer, and query-param tokens in logs, SSE, and diagnoses", async () => {
    const raw =
      "Authorization: Bearer tok_live_abc123 rnd_secretRenderKey99999 vcp_secretVercelKey99999 sbp_secretSupaKey99999 https://api.test/hook?token=querysecret123";
    const cleaned = redactSecrets(raw);
    expect(cleaned).not.toContain("tok_live_abc123");
    expect(cleaned).not.toContain("rnd_secretRenderKey99999");
    expect(cleaned).not.toContain("vcp_secretVercelKey99999");
    expect(cleaned).not.toContain("sbp_secretSupaKey99999");
    expect(cleaned).not.toContain("querysecret123");

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-p3a-sse-"));
    tempDirs.push(dataDir);
    const hostingRepo = createMemoryHostingRepo();
    const { base, store } = await startApp(hostingRepo, dataDir);
    const record = store.create("11111111-2222-3333-4444-555555555555", "secret-test", ALICE.id);
    store.addEvent(record.id, {
      role: "backend",
      platform: "render",
      stage: "failed",
      status: "failed",
      detail: "Auth failed with Bearer leak_evt_token rnd_leak123456789012",
    });
    store.addDiagnosis(record.id, {
      service: "backend",
      headline: "Error with vcp_leak123456789012",
      whatHappened: "Token sbp_leak123456789012 leaked",
      fixSteps: ["Remove ?api_key=my_query_leak"],
      confidence: "high",
      source: "rules",
      errorLines: ["Bearer line_leak_xyz"],
    });
    store.finish(record.id, {
      status: "failed",
      services: [],
      error: { message: "Failed using rnd_err123456789012", logs: ["vcp_errlog1234567890"] },
    });

    const getRes = await originalFetch(`${base}/api/deployments/${record.id}`, {
      headers: { Authorization: "Bearer alice" },
    });
    const getText = await getRes.text();
    expect(getText).not.toContain("leak_evt_token");
    expect(getText).not.toContain("rnd_leak123456789012");
    expect(getText).not.toContain("vcp_leak123456789012");
    expect(getText).not.toContain("sbp_leak123456789012");
    expect(getText).not.toContain("my_query_leak");
    expect(getText).not.toContain("line_leak_xyz");
    expect(getText).not.toContain("rnd_err123456789012");
    expect(getText).not.toContain("vcp_errlog1234567890");

    const sseRes = await originalFetch(`${base}/api/deployments/${record.id}/stream`, {
      headers: { Authorization: "Bearer alice" },
    });
    const sseText = await sseRes.text();
    expect(sseText).not.toContain("leak_evt_token");
    expect(sseText).not.toContain("rnd_leak123456789012");
    expect(sseText).not.toContain("vcp_leak123456789012");
    expect(sseText).not.toContain("line_leak_xyz");
    expect(sseText).not.toContain("rnd_err123456789012");

    // diagnoseFailure also masks extraSecrets values.
    const diag = await diagnoseFailure({
      service: "frontend",
      lines: ["Build failed reading MY_CUSTOM_ENV_VALUE_999"],
      plan: { summary: "site", projectType: "static-html" },
      projectDir: path.resolve(import.meta.dirname, "../../test-projects/html-basic"),
      rootDirectory: ".",
      provider: null,
      extraSecrets: ["MY_CUSTOM_ENV_VALUE_999"],
    });
    expect(JSON.stringify(diag)).not.toContain("MY_CUSTOM_ENV_VALUE_999");
  });
});
