import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  VercelApiError,
  checkUrlReachable,
  createDeployment,
  getDeployment,
  listTeams,
} from "./vercel.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("Vercel client", () => {
  it("creates a production deployment with inline base64 files", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ id: "dpl_123", url: "my-app-abc.vercel.app", readyState: "QUEUED" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await createDeployment("tok_test", {
      name: "my-app-abc",
      files: [{ file: "index.html", data: Buffer.from("<h1>Hi</h1>").toString("base64") }],
      projectSettings: {
        framework: null,
        installCommand: null,
        buildCommand: null,
        outputDirectory: ".",
      },
    });

    expect(result).toEqual({
      id: "dpl_123",
      url: "https://my-app-abc.vercel.app",
      status: "queued",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.vercel.com/v13/deployments");
    const body = JSON.parse(String(init.body));
    expect(body.target).toBe("production");
    expect(body.files[0]).toEqual({
      file: "index.html",
      data: Buffer.from("<h1>Hi</h1>").toString("base64"),
      encoding: "base64",
    });
  });

  it("uploads large projects via /v2/files before calling /v13/deployments", async () => {
    const bigRaw = Buffer.alloc(INLINE_PAYLOAD_LIMIT_BYTES + 100, "a");
    const expectedSha = crypto.createHash("sha1").update(bigRaw).digest("hex");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_big", url: "big-app.vercel.app", readyState: "BUILDING" }),
          { status: 200 },
        ),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await createDeployment("tok_test", {
      name: "big-app",
      files: [{ file: "bundle.js", data: bigRaw.toString("base64") }],
      projectSettings: { framework: "vite" },
    });

    expect(result.status).toBe("building");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [uploadUrl, uploadInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(uploadUrl).toBe("https://api.vercel.com/v2/files");
    expect((uploadInit.headers as Record<string, string>)["x-vercel-digest"]).toBe(expectedSha);

    const [, deployInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(String(deployInit.body));
    expect(body.files).toEqual([
      { file: "bundle.js", sha: expectedSha, size: bigRaw.length },
    ]);
  });

  it("throws VercelApiError with reconnect guidance on 403 responses", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: "forbidden", message: "Invalid token." } }),
          { status: 403 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "Scope missing." } }),
          { status: 403 },
        ),
      ) as unknown as typeof fetch;

    await expect(
      createDeployment("bad_tok", {
        name: "app",
        files: [{ file: "index.html", data: "PGgxPkhlbGxvPC9oMT4=" }],
        projectSettings: {},
      }),
    ).rejects.toMatchObject({
      name: "VercelApiError",
      status: 403,
      code: "forbidden",
      message: "Vercel denied access. Please disconnect your Vercel account and reconnect, making sure to approve access to all projects.",
    } satisfies Partial<VercelApiError>);

    await expect(
      createDeployment("limited_tok", {
        name: "app",
        files: [{ file: "index.html", data: "PGgxPkhlbGxvPC9oMT4=" }],
        projectSettings: {},
      }),
    ).rejects.toMatchObject({
      name: "VercelApiError",
      status: 403,
      message: "Vercel denied access. Please disconnect your Vercel account and reconnect, making sure to approve access to all projects.",
    } satisfies Partial<VercelApiError>);
  });

  it("prefers production alias in getDeployment and lists teams", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "dpl_1",
            readyState: "READY",
            url: "my-app-abc123-team.vercel.app",
            alias: ["my-app.vercel.app"],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            teams: [{ id: "team_1", slug: "acme", name: "Acme Corp" }],
          }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch;

    const ready = await getDeployment("tok_test", "dpl_1");
    expect(ready.url).toBe("https://my-app.vercel.app");

    const teams = await listTeams("tok_test");
    expect(teams).toEqual([{ id: "team_1", slug: "acme", name: "Acme Corp" }]);
  });

  it("detects public reachability vs Vercel deployment protection", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: "https://vercel.com/login?next=..." },
        }),
      ) as unknown as typeof fetch;

    expect(await checkUrlReachable("https://public-site.vercel.app")).toEqual({
      reachable: true,
      protectionDetected: false,
    });
    expect(await checkUrlReachable("https://protected-preview.vercel.app")).toEqual({
      reachable: false,
      protectionDetected: true,
    });
  });

  it("maps readyState values in getDeployment", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_1", readyState: "READY", url: "live-site.vercel.app" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_1", readyState: "ERROR", errorMessage: "Build failed" }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch;

    const ready = await getDeployment("tok_test", "dpl_1");
    expect(ready).toEqual({
      id: "dpl_1",
      status: "ready",
      url: "https://live-site.vercel.app",
      error: null,
    });

    const errored = await getDeployment("tok_test", "dpl_1");
    expect(errored).toEqual({
      id: "dpl_1",
      status: "error",
      url: null,
      error: "Build failed",
    });
  });

  it("creates project and upserts env vars before creating deployment", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "prj_1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ created: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "dpl_env", url: "env-app.vercel.app", readyState: "QUEUED" }),
          { status: 200 },
        ),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await createDeployment("tok_test", {
      name: "env-app",
      files: [{ file: "index.html", data: "PGgxPkhlbGxvPC9oMT4=" }],
      projectSettings: { framework: "vite" },
      env: { VITE_API_URL: "https://api.example.com" },
    });

    expect(result.id).toBe("dpl_env");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe("https://api.vercel.com/v10/projects");
    expect((fetchMock.mock.calls[1] as [string])[0]).toBe(
      "https://api.vercel.com/v10/projects/env-app/env?upsert=true",
    );
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))).toEqual({
      key: "VITE_API_URL",
      value: "https://api.example.com",
      type: "encrypted",
      target: ["production", "preview"],
    });
    expect((fetchMock.mock.calls[2] as [string])[0]).toBe(
      "https://api.vercel.com/v13/deployments",
    );
  });
});
