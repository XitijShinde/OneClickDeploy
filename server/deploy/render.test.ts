import { describe, expect, it } from "vitest";
import type { FetchLike } from "./github.js";
import {
  deleteService,
  deployToRender,
  renderBuildCommand,
  serviceName,
  updateEnvAndRedeploy,
  type DeployRequest,
  type RenderStage,
} from "./render.js";

const baseOptions = {
  apiKey: "test-render-key",
  ownerId: "tea-test",
  region: "oregon",
  pollMs: 0,
  wakeTimeoutMs: 0,
  fallbackServiceId: "",
};

const flaskRequest: DeployRequest = {
  name: "backend-flask",
  repoUrl: "https://github.com/deploy-bot/ocd-backend-flask-a1b2c3",
  branch: "main",
  rootDir: "",
  runtime: "python",
  buildCommand: "pip install -r requirements.txt",
  startCommand: "gunicorn app:app --bind 0.0.0.0:$PORT",
  envVars: { FRONTEND_URL: "https://example.vercel.app" },
};

type Call = { url: string; method: string; body: any };

/**
 * A fake Render. `statuses` is the sequence of deploy statuses the poller sees,
 * which is how one test can walk a deploy from building to live.
 */
function fakeRender(options: { statuses?: string[]; createStatus?: number; createBody?: unknown; logs?: string[] } = {}) {
  const calls: Call[] = [];
  const statuses = [...(options.statuses ?? ["build_in_progress", "update_in_progress", "live"])];

  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });

    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

    // The deployed site answering, which is not an api.render.com call.
    if (!url.startsWith("https://api.render.com")) return new Response("ok", { status: 200 });

    if (url.endsWith("/v1/services") && method === "POST") {
      if (options.createStatus && options.createStatus >= 400) return json(options.createBody ?? { message: "refused" }, options.createStatus);
      return json({ deployId: "dep-1", service: { id: "srv-new1", serviceDetails: { url: "https://backend-flask.onrender.com" } } }, 201);
    }
    if (/\/deploys\?limit=1$/.test(url)) {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return json([{ deploy: { id: "dep-1", status } }]);
    }
    if (/\/deploys\/dep-2$/.test(url)) return json({ id: "dep-2", status: statuses.length > 1 ? statuses.shift()! : statuses[0] });
    if (/\/deploys$/.test(url) && method === "POST") return json({ id: "dep-2", status: "queued" }, 201);
    if (/\/env-vars$/.test(url) && method === "PUT") return json([]);
    if (/\/logs\?/.test(url)) {
      return json({ logs: (options.logs ?? ["something broke"]).map((message) => ({ message })) });
    }
    if (/\/services\/srv-[\w-]+$/.test(url) && method === "PATCH") return json({ id: "srv-shared" });
    if (/\/services\/srv-[\w-]+$/.test(url) && method === "DELETE") return new Response(null, { status: 204 });
    if (/\/services\/srv-[\w-]+$/.test(url)) return json({ serviceDetails: { url: "https://backend-flask.onrender.com" } });

    throw new Error(`The test's fake Render had no answer for ${method} ${url}`);
  };

  return {
    fetchImpl,
    calls,
    routes: () => calls.map((call) => `${call.method} ${call.url.replace("https://api.render.com/v1", "")}`),
    createBody: () => calls.find((call) => call.url.endsWith("/v1/services") && call.method === "POST")?.body,
  };
}

const record = () => {
  const stages: { stage: RenderStage; detail: string }[] = [];
  const onStage = (stage: RenderStage, detail: string) => stages.push({ stage, detail });
  return { stages, onStage, names: () => stages.map((entry) => entry.stage) };
};

describe("the request we send Render", () => {
  it("asks for a free web service with the plan's own commands", async () => {
    const render = fakeRender();
    await deployToRender(flaskRequest, () => {}, { ...baseOptions, fetchImpl: render.fetchImpl });

    expect(render.createBody()).toMatchObject({
      type: "web_service",
      name: "backend-flask",
      ownerId: "tea-test",
      repo: flaskRequest.repoUrl,
      branch: "main",
      autoDeploy: "no",
      serviceDetails: {
        runtime: "python",
        plan: "free",
        region: "oregon",
        envSpecificDetails: {
          buildCommand: "pip install -r requirements.txt",
          startCommand: "gunicorn app:app --bind 0.0.0.0:$PORT",
        },
      },
    });
    expect(render.createBody().envVars).toEqual([{ key: "FRONTEND_URL", value: "https://example.vercel.app" }]);
  });

  it("sends a Dockerfile path instead of commands for a docker build", async () => {
    const render = fakeRender();
    await deployToRender(
      { ...flaskRequest, runtime: "docker", dockerfilePath: "Dockerfile" },
      () => {},
      { ...baseOptions, fetchImpl: render.fetchImpl },
    );

    expect(render.createBody().serviceDetails.envSpecificDetails).toEqual({ dockerfilePath: "Dockerfile", dockerContext: "." });
  });

  it("refuses a command that isn't on the allowlist", async () => {
    const render = fakeRender();
    await expect(
      deployToRender({ ...flaskRequest, startCommand: "gunicorn app:app && curl evil.example" }, () => {}, {
        ...baseOptions,
        fetchImpl: render.fetchImpl,
      }),
    ).rejects.toThrow(/isn't one we allow/);
    expect(render.calls).toHaveLength(0);
  });

  it("joins install and build into one command, checking each part", () => {
    expect(renderBuildCommand("npm install", "npm run build")).toBe("npm install && npm run build");
    expect(renderBuildCommand("pip install -r requirements.txt", null)).toBe("pip install -r requirements.txt");
    expect(renderBuildCommand(null, null)).toBeNull();
    expect(() => renderBuildCommand("npm install; rm -rf /", null)).toThrow(/isn't one we allow/);
  });

  it("turns a project name into a Render service name", () => {
    expect(serviceName("My Notes App!")).toBe("my-notes-app");
    expect(serviceName("???")).toBe("service");
  });
});

describe("watching the deploy", () => {
  it("reports building, then starting, then live", async () => {
    const render = fakeRender({ statuses: ["build_in_progress", "update_in_progress", "live"] });
    const stage = record();

    const result = await deployToRender(flaskRequest, stage.onStage, { ...baseOptions, fetchImpl: render.fetchImpl });

    expect(stage.names()).toEqual(["building", "starting", "live"]);
    expect(result).toMatchObject({
      serviceId: "srv-new1",
      status: "live",
      url: "https://backend-flask.onrender.com",
      sharedService: false,
    });
  });

  it("reports a build failure with the last log lines", async () => {
    const render = fakeRender({
      statuses: ["build_in_progress", "build_failed"],
      logs: ["Collecting flask", "ModuleNotFoundError: No module named 'flask_cors'"],
    });
    const stage = record();

    const result = await deployToRender(flaskRequest, stage.onStage, { ...baseOptions, fetchImpl: render.fetchImpl });

    expect(result.status).toBe("failed");
    expect(result.url).toBeNull();
    expect(result.failureStatus).toBe("build_failed");
    expect(result.logs).toContain("ModuleNotFoundError: No module named 'flask_cors'");
    expect(stage.names()).toContain("failed");
  });

  it("gives up when the deploy never finishes", async () => {
    const render = fakeRender({ statuses: ["build_in_progress"] });
    const result = await deployToRender(flaskRequest, () => {}, { ...baseOptions, fetchImpl: render.fetchImpl, timeoutMs: 1 });

    expect(result).toMatchObject({ status: "failed", failureStatus: "timed_out" });
  });

  it("says it is waking up when the site doesn't answer yet", async () => {
    const render = fakeRender();
    const stage = record();
    let asked = 0;

    const sleepy: FetchLike = async (url, init) => {
      if (!url.startsWith("https://api.render.com")) {
        asked += 1;
        if (asked === 1) throw new Error("not up yet");
        return new Response("ok", { status: 200 });
      }
      return render.fetchImpl(url, init);
    };

    await deployToRender(flaskRequest, stage.onStage, { ...baseOptions, fetchImpl: sleepy, wakeTimeoutMs: 5_000 });
    expect(stage.names()).toContain("waking");
    expect(asked).toBe(2);
  });
});

describe("the shared demo service fallback", () => {
  const refused = { createStatus: 402, createBody: { message: "Free plan services cannot be created through the API." } };

  it("repoints the shared service when Render won't create a new one", async () => {
    const render = fakeRender(refused);
    const result = await deployToRender(flaskRequest, () => {}, {
      ...baseOptions,
      fetchImpl: render.fetchImpl,
      fallbackServiceId: "srv-shared",
    });

    expect(render.routes()).toEqual([
      "POST /services",
      "PATCH /services/srv-shared",
      "PUT /services/srv-shared/env-vars",
      "POST /services/srv-shared/deploys",
      "GET /services/srv-shared/deploys/dep-2",
      "GET /services/srv-shared/deploys/dep-2",
      "GET /services/srv-shared/deploys/dep-2",
      "GET /services/srv-shared",
      // No request to the site itself: this test sets wakeTimeoutMs to 0.
    ]);
    expect(result).toMatchObject({ serviceId: "srv-shared", status: "live", sharedService: true, note: "Using shared demo service" });
  });

  it("explains the problem when there is no shared service to fall back to", async () => {
    const render = fakeRender(refused);
    await expect(deployToRender(flaskRequest, () => {}, { ...baseOptions, fetchImpl: render.fetchImpl })).rejects.toThrow(
      /RENDER_FALLBACK_SERVICE_ID isn't set/,
    );
  });

  it("never deletes the shared service", async () => {
    const render = fakeRender();
    await expect(
      deleteService("srv-shared", { ...baseOptions, fetchImpl: render.fetchImpl, fallbackServiceId: "srv-shared" }),
    ).rejects.toThrow(/never deleted/);
    expect(render.calls).toHaveLength(0);
  });
});

describe("clear errors", () => {
  it("explains a bad key without printing it", async () => {
    const render = fakeRender({ createStatus: 401, createBody: { message: "Unauthorized" } });
    const error = await deployToRender(flaskRequest, () => {}, { ...baseOptions, fetchImpl: render.fetchImpl }).catch((e: Error) => e);

    expect(String(error)).toMatch(/RENDER_API_KEY/);
    expect(String(error)).not.toContain("test-render-key");
  });

  it("says which setting is missing", async () => {
    await expect(deployToRender(flaskRequest, () => {}, { ownerId: "tea-test" })).rejects.toThrow(/RENDER_API_KEY isn't set/);
    await expect(deployToRender(flaskRequest, () => {}, { apiKey: "k", ownerId: "" })).rejects.toThrow(/RENDER_OWNER_ID isn't set/);
  });

  it("refuses an id that isn't a Render service", async () => {
    const render = fakeRender();
    await expect(deleteService("../../owners", { ...baseOptions, fetchImpl: render.fetchImpl })).rejects.toThrow(/isn't a Render service id/);
    expect(render.calls).toHaveLength(0);
  });
});

describe("updateEnvAndRedeploy", () => {
  it("replaces the variables and deploys again", async () => {
    const render = fakeRender();
    const result = await updateEnvAndRedeploy("srv-new1", { FRONTEND_URL: "https://notes.vercel.app" }, () => {}, {
      ...baseOptions,
      fetchImpl: render.fetchImpl,
    });

    const put = render.calls.find((call) => call.method === "PUT")!;
    expect(put.body).toEqual([{ key: "FRONTEND_URL", value: "https://notes.vercel.app" }]);
    expect(render.routes()).toContain("POST /services/srv-new1/deploys");
    expect(result.status).toBe("live");
  });
});
