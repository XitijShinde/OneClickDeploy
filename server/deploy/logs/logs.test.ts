import { describe, expect, it } from "vitest";
import type { FetchLike } from "../github.js";
import { cleanLines, levelOf, makeRedactor, stripAnsi } from "./clean.js";
import { fetchRenderLogsSince, followRenderLogs } from "./render.js";
import { createLogSession } from "./session.js";
import { createStageTracker, stageFor } from "./stages.js";
import { fetchVercelEvents, toRawLines as vercelLines } from "./vercel.js";

// Recorded-style logs from both platforms. No test here touches the network.

const RENDER_PYTHON = [
  "==> Cloning from https://github.com/deploy-bot/ocd-campus-events-1a2b3c",
  "==> Checking out commit 4f2a9c1 in branch main",
  "==> Using Python version 3.11.9 (default)",
  "==> Running build command 'pip install -r requirements.txt'...",
  "Collecting Flask==3.0.3",
  "  Downloading flask-3.0.3-py3-none-any.whl (101 kB)",
  "Collecting gunicorn==22.0.0",
  "Installing collected packages: Werkzeug, Flask, gunicorn",
  "Successfully installed Flask-3.0.3 Werkzeug-3.0.3 gunicorn-22.0.0",
  "==> Uploading build...",
  "==> Build successful 🎉",
  "==> Deploying...",
  "==> Running 'gunicorn app:app --bind 0.0.0.0:$PORT'",
  "[2026-12-08 10:01:02 +0000] [52] [INFO] Starting gunicorn 22.0.0",
  "[2026-12-08 10:01:02 +0000] [52] [INFO] Listening at: http://0.0.0.0:10000 (52)",
  "==> Your service is live 🎉",
];

const RENDER_NODE = [
  "==> Cloning from https://github.com/deploy-bot/ocd-notes-api-9f8e7d",
  "==> Running build command 'npm install'...",
  "added 64 packages, and audited 65 packages in 3s",
  "==> Build successful 🎉",
  "==> Running 'node server.js'",
  "Server running on port 10000",
  "==> Your service is live 🎉",
];

const VERCEL_VITE = [
  "Cloning github.com/someone/notes-web (Branch: main, Commit: 1a2b3c4)",
  "Running \"install\" command: `npm install`...",
  "added 212 packages in 9s",
  "Running \"npm run build\"",
  "vite v5.4.2 building for production...",
  "✓ built in 3.21s",
  "Deployment completed",
];

const VERCEL_NEXT = [
  "Retrieving list of deployment files...",
  "Installing dependencies...",
  "added 318 packages in 14s",
  "Creating an optimized production build ...",
  "✓ Compiled successfully",
  "Deployment completed",
];

function friendlySteps(lines: string[]) {
  const tracker = createStageTracker();
  return lines.map((line) => tracker.next(stageFor(line))).filter((step) => step !== null);
}

describe("friendly stages", () => {
  it("follows a Render Python deploy from code to live", () => {
    const steps = friendlySteps(RENDER_PYTHON);
    expect([...new Set(steps.map((step) => step!.stage))]).toEqual(["code", "install", "build", "start", "live"]);
    expect(steps.map((step) => step!.message)).toContain("Installed 3 packages your project needs");
    expect(steps.at(-1)?.message).toBe("Your app is live");
  });

  it("follows a Render Node deploy and counts the packages", () => {
    const steps = friendlySteps(RENDER_NODE);
    expect(steps.map((step) => step!.message)).toEqual([
      "Getting your code ready",
      "Installing the packages your project needs",
      "Installed 64 packages your project needs",
      "Your project built without errors",
      "Starting your server",
      "Your app is live",
    ]);
  });

  it("follows a Vercel Vite build", () => {
    const steps = friendlySteps(VERCEL_VITE);
    expect(steps.map((step) => step!.message)).toEqual([
      "Getting your code ready",
      "Installing the packages your project needs",
      "Installed 212 packages your project needs",
      "Building your website",
      "Your app is live",
    ]);
  });

  it("follows a Vercel Next.js build", () => {
    const stages = friendlySteps(VERCEL_NEXT).map((step) => step!.stage);
    expect([...new Set(stages)]).toEqual(["code", "install", "build", "live"]);
  });

  it("never goes backwards and never repeats itself", () => {
    const tracker = createStageTracker();
    expect(tracker.next({ stage: "start", message: "Starting your server" })).not.toBeNull();
    expect(tracker.next({ stage: "install", message: "Installing the packages your project needs" })).toBeNull();
    expect(tracker.next({ stage: "start", message: "Starting your server" })).toBeNull();
  });

  it("ignores lines that say nothing about progress", () => {
    expect(stageFor("GET /api/notes 200 12ms")).toBeNull();
    expect(stageFor("  Building wheel for psycopg2 (setup.py) ... done")).toBeNull();
  });
});

describe("cleaning lines", () => {
  it("strips colour codes", () => {
    expect(stripAnsi("\u001b[32m✓\u001b[39m built in \u001b[1m3s\u001b[22m")).toBe("✓ built in 3s");
    // Recorded from a real Render deploy.
    expect(stripAnsi("==>\u001b(B Running 'gunicorn app:app'\u001b(B")).toBe("==> Running 'gunicorn app:app'");
  });

  it("hides our secret patterns and the values of the variables we set", () => {
    const redact = makeRedactor(["postgres://user:hunter2-long@db.neon.tech/app", "s3cr3t-value-123"]);
    const text = redact("connecting to postgres://user:hunter2-long@db.neon.tech/app with s3cr3t-value-123 and sk-abcdefghijklmnopqrstuvwx");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("s3cr3t-value-123");
    expect(text).not.toContain("sk-abcdefghijklmnop");
  });

  it("doesn't blank out ordinary words for very short values", () => {
    expect(makeRedactor(["1", "on"])("listening on port 1")).toBe("listening on port 1");
  });

  it("drops lines already sent, by id or by time and text", () => {
    const seen = new Set<string>();
    const base = { service: "backend" as const, platform: "render" as const };
    const first = cleanLines([{ id: "a", ts: "t1", text: "one" }, { ts: "t2", text: "two" }], base, (t) => t, seen);
    const again = cleanLines([{ id: "a", ts: "t1", text: "one" }, { ts: "t2", text: "two" }, { ts: "t3", text: "three" }], base, (t) => t, seen);
    expect(first.map((line) => line.text)).toEqual(["one", "two"]);
    expect(again.map((line) => line.text)).toEqual(["three"]);
  });

  it("marks errors and warnings", () => {
    expect(levelOf("ModuleNotFoundError: No module named 'x'")).toBe("error");
    expect(levelOf("npm ERR! Missing script: \"build\"")).toBe("error");
    expect(levelOf("Traceback (most recent call last):")).toBe("error");
    expect(levelOf("npm WARN deprecated inflight@1.0.6")).toBe("warn");
    expect(levelOf("Listening at: http://0.0.0.0:10000")).toBe("info");
  });

  it("announces stages from a whole session", () => {
    const stages: string[] = [];
    const session = createLogSession({ service: "backend", platform: "render", onStage: (s) => stages.push(s.stage) });
    session.add(RENDER_PYTHON.map((text, index) => ({ id: String(index), ts: String(index), text })));
    session.add(RENDER_PYTHON.map((text, index) => ({ id: String(index), ts: String(index), text })));
    expect(session.texts()).toHaveLength(RENDER_PYTHON.length);
    expect(stages.at(-1)).toBe("live");
  });
});

// A recording Render API: answers /logs with the pages it is given.
function fakeRenderLogs(pages: { logs: any[]; hasMore?: boolean; nextStartTime?: string }[]) {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const page = pages.shift() ?? { logs: [] };
    return new Response(JSON.stringify({ hasMore: false, nextStartTime: "2026-12-08T10:09:00Z", nextEndTime: "", ...page }), { status: 200 });
  };
  return { fetchImpl, urls };
}

const options = (fetchImpl: FetchLike) => ({ apiKey: "rnd_test", ownerId: "tea-1", fetchImpl });

describe("reading Render logs", () => {
  it("asks for build and app logs of one service, oldest first", async () => {
    const render = fakeRenderLogs([{ logs: [] }]);
    await fetchRenderLogsSince("srv-1", "2026-12-08T10:00:00.000Z", options(render.fetchImpl));

    const url = new URL(render.urls[0]);
    expect(url.pathname).toBe("/v1/logs");
    expect(url.searchParams.get("ownerId")).toBe("tea-1");
    expect(url.searchParams.getAll("resource")).toEqual(["srv-1"]);
    expect(url.searchParams.getAll("type")).toEqual(["build", "app"]);
    expect(url.searchParams.get("direction")).toBe("forward");
    expect(url.searchParams.get("startTime")).toBe("2026-12-08T10:00:00.000Z");
    expect(Number(url.searchParams.get("limit"))).toBeLessThanOrEqual(100);
  });

  it("follows pages, keeps levels from labels, and resumes from the newest line", async () => {
    const render = fakeRenderLogs([
      { logs: [{ id: "1", timestamp: "2026-12-08T10:00:01Z", message: "Collecting flask", labels: [{ name: "type", value: "build" }] }], hasMore: true, nextStartTime: "2026-12-08T10:00:02Z" },
      { logs: [{ id: "2", timestamp: "2026-12-08T10:00:03Z", message: "boom", labels: [{ name: "level", value: "error" }] }] },
    ]);
    const result = await fetchRenderLogsSince("srv-1", "2026-12-08T10:00:00Z", options(render.fetchImpl));

    expect(result.lines.map((line) => line.text)).toEqual(["Collecting flask", "boom"]);
    expect(result.lines[1].level).toBe("error");
    expect(new URL(render.urls[1]).searchParams.get("startTime")).toBe("2026-12-08T10:00:02Z");
    expect(result.nextStartTime).toBe("2026-12-08T10:00:03Z");
  });

  it("returns nothing, rather than throwing, when Render refuses", async () => {
    const fetchImpl: FetchLike = async () => new Response("{}", { status: 500 });
    const result = await fetchRenderLogsSince("srv-1", "2026-12-08T10:00:00Z", options(fetchImpl));
    expect(result.lines).toEqual([]);
  });

  it("does one last read when stopped, so the final error isn't missed", async () => {
    const render = fakeRenderLogs([{ logs: [{ id: "9", timestamp: "2026-12-08T10:00:05Z", message: "==> Exited with status 1" }] }]);
    const seen: string[] = [];
    const follower = followRenderLogs("srv-1", new Date("2026-12-08T10:00:00Z"), (lines) => seen.push(...lines.map((l) => l.text)), {
      ...options(render.fetchImpl),
      intervalMs: 60_000,
    });
    await follower.stop();
    expect(seen).toEqual(["==> Exited with status 1"]);
  });
});

describe("reading Vercel build events", () => {
  const recorded = [
    { type: "command", created: 1765188000000, payload: { id: "e1", serial: "1", date: 1765188000000, text: "Running \"npm run build\"", deploymentId: "dpl_1" } },
    { type: "stdout", created: 1765188001000, payload: { id: "e2", serial: "2", date: 1765188001000, text: "vite v5.4.2 building for production...", deploymentId: "dpl_1" } },
    { type: "stderr", created: 1765188002000, payload: { id: "e3", serial: "3", date: 1765188002000, text: "Could not resolve \"./components/Header\" from \"src/App.jsx\"", deploymentId: "dpl_1" } },
    { type: "delimiter", created: 1765188003000, payload: { id: "e4", serial: "4", date: 1765188003000, deploymentId: "dpl_1" } },
    { type: "deployment-state", created: 1765188004000, payload: { id: "e5", serial: "5", date: 1765188004000, deploymentId: "dpl_1" } },
  ];

  it("keeps only events with log text, and marks stderr as an error", () => {
    const lines = vercelLines(recorded);
    expect(lines.map((line) => line.text)).toEqual([
      "Running \"npm run build\"",
      "vite v5.4.2 building for production...",
      "Could not resolve \"./components/Header\" from \"src/App.jsx\"",
    ]);
    expect(lines[2].level).toBe("error");
    expect(lines[0].ts).toBe(new Date(1765188000000).toISOString());
  });

  it("asks for the build events of one deployment since a time", async () => {
    const calls: { url: string; auth: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, auth: String((init?.headers as Record<string, string>)?.authorization ?? "") });
      return new Response(JSON.stringify(recorded), { status: 200 });
    };
    const result = await fetchVercelEvents("dpl_1", 1765187999000, { token: "vt_test", teamId: "team_1", fetchImpl });

    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/v3/deployments/dpl_1/events");
    expect(url.searchParams.get("builds")).toBe("1");
    expect(url.searchParams.get("since")).toBe("1765187999000");
    expect(url.searchParams.get("teamId")).toBe("team_1");
    expect(calls[0].auth).toBe("Bearer vt_test");
    expect(result.newest).toBe(1765188004000);
    expect(result.lines).toHaveLength(3);
  });

  it("says clearly when the token is missing", async () => {
    const saved = process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_TOKEN;
    await expect(fetchVercelEvents("dpl_1", 0, {})).rejects.toThrow("VERCEL_TOKEN");
    if (saved !== undefined) process.env.VERCEL_TOKEN = saved;
  });
});

describe("Vercel's opening lines", () => {
  it("doesn't skip the install step because of the build machine line", () => {
    expect(stageFor("Running build in Washington, D.C., USA (East) – iad1")).toBeNull();
    expect(stageFor('Running "install" command: `npm install`...')?.stage).toBe("install");
  });
});
