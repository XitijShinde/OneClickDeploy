import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import session from "express-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthRouter } from "../auth/routes.js";
import type { AuthUser } from "../auth/supabase.js";
import { decryptString, encryptString, parseEncryptionKey } from "./crypto.js";
import { createIntegrationRouter, type IntegrationConfig } from "./integration.js";
import { EncryptedTokenStore } from "./tokenStore.js";

const ALICE: AuthUser = { id: "usr-alice", email: "alice@example.com", name: "Alice", avatarUrl: null, providers: ["google"] };
const BOB: AuthUser = { id: "usr-bob", email: "bob@example.com", name: "Bob", avatarUrl: null, providers: ["email"] };
const mockVerifyToken = async (token: string): Promise<AuthUser | null> => {
  if (token === "alice-token") return ALICE;
  if (token === "bob-token") return BOB;
  return null;
};

const originalFetch = globalThis.fetch;
const servers: http.Server[] = [];

const testKeyHex = crypto.randomBytes(32).toString("hex");
const testConfig: IntegrationConfig = {
  clientId: "oac_client_123",
  clientSecret: "sec_secret_456",
  slug: "oneclickdeploy",
  appUrl: "http://localhost:5173",
  cookieSecret: "session_secret_789",
  isProduction: false,
  allowPastedToken: false,
};

async function startIntegrationApp(tokenStore: EncryptedTokenStore) {
  const app = express();
  app.use(
    session({
      secret: testConfig.cookieSecret,
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: "lax" },
    }),
  );
  app.use("/api", createAuthRouter("/tmp/unused-ocd-test", { verifyToken: mockVerifyToken }));
  app.use(
    "/api",
    createIntegrationRouter({
      tokenStore,
      getConfig: () => testConfig,
      verifyToken: mockVerifyToken,
    }),
  );

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind server");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("token encryption round trip", () => {
  it("encrypts and decrypts tokens cleanly and rejects tampering", () => {
    const key = parseEncryptionKey(testKeyHex);
    const encrypted = encryptString("vcp_integration_token", key);
    expect(encrypted).not.toContain("vcp_integration_token");
    expect(decryptString(encrypted, key)).toBe("vcp_integration_token");

    const parts = encrypted.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    expect(() => decryptString(tampered, key)).toThrow();
  });
});

describe("Vercel Integration routes", () => {
  it("redirects to Vercel install URL and rejects state mismatch", async () => {
    const key = parseEncryptionKey(testKeyHex);
    const store = new EncryptedTokenStore(key);
    const baseUrl = await startIntegrationApp(store);

    const installRes = await originalFetch(`${baseUrl}/api/integrations/vercel/install`, {
      redirect: "manual",
    });
    expect(installRes.status).toBe(302);
    const location = installRes.headers.get("location") ?? "";
    expect(location).toMatch(/^https:\/\/vercel\.com\/integrations\/oneclickdeploy\/new\?state=/);

    const stateCookie = (installRes.headers.get("set-cookie") ?? "").split(";")[0];

    const mismatchRes = await originalFetch(
      `${baseUrl}/api/integrations/vercel/callback?code=code_1&state=wrong_state`,
      { headers: { Cookie: stateCookie } },
    );
    expect(mismatchRes.status).toBe(400);
    expect((await mismatchRes.json()).error).toMatch(/state/i);

    const noCookieRes = await originalFetch(
      `${baseUrl}/api/integrations/vercel/callback?code=code_1&state=anything`,
    );
    expect(noCookieRes.status).toBe(400);
  });

  it("exchanges code with form-urlencoded body, never leaks token in /api/me, and disconnects", async () => {
    const key = parseEncryptionKey(testKeyHex);
    const store = new EncryptedTokenStore(key);
    const baseUrl = await startIntegrationApp(store);

    const installRes = await originalFetch(`${baseUrl}/api/integrations/vercel/install`, {
      redirect: "manual",
    });
    const installUrl = new URL(installRes.headers.get("location")!);
    const state = installUrl.searchParams.get("state")!;
    const stateCookie = (installRes.headers.get("set-cookie") ?? "").split(";")[0];

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "int_secret_token_xyz",
            token_type: "Bearer",
            installation_id: "icfg_abc",
            user_id: "usr_123",
            team_id: "team_999",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "team_999", name: "Acme Team", slug: "acme" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const cbRes = await originalFetch(
      `${baseUrl}/api/integrations/vercel/callback?code=auth_code_1&state=${encodeURIComponent(state)}&configurationId=icfg_abc&teamId=team_999`,
      { redirect: "manual", headers: { Cookie: stateCookie } },
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("http://localhost:5173/");

    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe("https://api.vercel.com/v2/oauth/access_token");
    expect((tokenInit.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    const form = new URLSearchParams(String(tokenInit.body));
    expect(form.get("client_id")).toBe("oac_client_123");
    expect(form.get("client_secret")).toBe("sec_secret_456");
    expect(form.get("code")).toBe("auth_code_1");
    expect(form.get("redirect_uri")).toBe("http://localhost:5173/api/integrations/vercel/callback");

    const sessionCookie = (cbRes.headers.get("set-cookie") ?? "")
      .split(",")
      .map((c) => c.trim().split(";")[0])
      .find((c) => c.startsWith("connect.sid="))!;
    expect(sessionCookie).toBeTruthy();

    const meRes = await originalFetch(`${baseUrl}/api/me`, {
      headers: { Cookie: sessionCookie },
    });
    expect(meRes.status).toBe(200);
    const meBody = await meRes.text();
    expect(meBody).not.toContain("int_secret_token_xyz");
    expect(JSON.parse(meBody)).toEqual({
      canConnect: true,
      connected: true,
      accountName: "Acme Team",
      isTeam: true,
      teamId: "team_999",
      allowPastedToken: false,
    });

    const disconnectRes = await originalFetch(`${baseUrl}/api/integrations/vercel/disconnect`, {
      method: "POST",
      headers: { Cookie: sessionCookie },
    });
    expect(disconnectRes.status).toBe(200);
    expect(store.get("icfg_abc")).toBeUndefined();
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[0]).toBe(
      "https://api.vercel.com/v1/integrations/configuration/icfg_abc?teamId=team_999",
    );

    const meAfter = await originalFetch(`${baseUrl}/api/me`, {
      headers: { Cookie: sessionCookie },
    });
    expect(await meAfter.json()).toEqual({ canConnect: true, connected: false, allowPastedToken: false });
  });

  it("binds a Vercel OAuth connection to the preparing Supabase user and hides it from others", async () => {
    const key = parseEncryptionKey(testKeyHex);
    const store = new EncryptedTokenStore(key);
    const baseUrl = await startIntegrationApp(store);

    const prepRes = await originalFetch(`${baseUrl}/api/auth/vercel/prepare`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token" },
    });
    expect(prepRes.status).toBe(200);
    const sessionCookie = (prepRes.headers.get("set-cookie") ?? "").split(";")[0];
    expect(sessionCookie).toBeTruthy();

    const installRes = await originalFetch(`${baseUrl}/api/integrations/vercel/install`, {
      redirect: "manual",
      headers: { Cookie: sessionCookie },
    });
    const installUrl = new URL(installRes.headers.get("location")!);
    const state = installUrl.searchParams.get("state")!;
    const stateCookie = (installRes.headers.get("set-cookie") ?? "").split(";")[0];

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: "int_tok_alice", installation_id: "icfg_alice_bind", team_id: null }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ user: { name: "Alice Vercel" } }), { status: 200 }),
      ) as unknown as typeof fetch;

    const cbRes = await originalFetch(
      `${baseUrl}/api/integrations/vercel/callback?code=code_alice&state=${encodeURIComponent(state)}`,
      { redirect: "manual", headers: { Cookie: `${sessionCookie}; ${stateCookie}` } },
    );
    expect(cbRes.status).toBe(302);

    // Alice sees her Vercel connection.
    const aliceMe = await originalFetch(`${baseUrl}/api/me`, {
      headers: { Cookie: sessionCookie, Authorization: "Bearer alice-token" },
    });
    expect(await aliceMe.json()).toMatchObject({ connected: true, accountName: "Alice Vercel" });

    // Bob (and unauthenticated callers) cannot see or reuse Alice's connection.
    const bobMe = await originalFetch(`${baseUrl}/api/me`, {
      headers: { Cookie: sessionCookie, Authorization: "Bearer bob-token" },
    });
    expect(await bobMe.json()).toMatchObject({ connected: false, canConnect: true });

    const anonMe = await originalFetch(`${baseUrl}/api/me`, {
      headers: { Cookie: sessionCookie },
    });
    expect(await anonMe.json()).toMatchObject({ connected: false, canConnect: true });
  });

  it("redirects browser clients back with vercel_error=cancelled when OAuth is denied", async () => {
    const key = parseEncryptionKey(testKeyHex);
    const store = new EncryptedTokenStore(key);
    const baseUrl = await startIntegrationApp(store);

    const htmlRes = await originalFetch(
      `${baseUrl}/api/integrations/vercel/callback?error=access_denied`,
      { redirect: "manual", headers: { Accept: "text/html" } },
    );
    expect(htmlRes.status).toBe(302);
    expect(htmlRes.headers.get("location")).toBe("http://localhost:5173/?vercel_error=cancelled");

    const jsonRes = await originalFetch(
      `${baseUrl}/api/integrations/vercel/callback?error=access_denied`,
      { redirect: "manual", headers: { Accept: "application/json" } },
    );
    expect(jsonRes.status).toBe(400);
  });
});
