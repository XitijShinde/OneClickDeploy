import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { collectPushFiles, deleteRepo, oversizedFile, pushProjectToGitHub, repoSlug, type FetchLike } from "./github.js";

const projects = path.resolve(import.meta.dirname, "../../test-projects");
const flask = path.join(projects, "backend-flask");

const baseOptions = { token: "test-token-value", owner: "deploy-bot", retryDelayMs: 0 };

type Call = { url: string; method: string; body: any };

type Rule = { match: RegExp; method?: string; status?: number; body?: unknown; headers?: Record<string, string> };

// A fake GitHub. Every request is recorded, and the first matching rule wins,
// so a test only has to describe the responses it cares about.
function fakeGitHub(rules: Rule[] = []) {
  const calls: Call[] = [];
  let blobs = 0;

  const defaults: Rule[] = [
    { match: /\/user$/, body: { login: "deploy-bot" } },
    { match: /\/repos$/, method: "POST", status: 201, body: { name: "ocd-backend-flask-a1b2c3", full_name: "deploy-bot/ocd-backend-flask-a1b2c3", html_url: "https://github.com/deploy-bot/ocd-backend-flask-a1b2c3", default_branch: "main" } },
    { match: /\/git\/ref\/heads\//, body: { object: { sha: "first-commit" } } },
    { match: /\/git\/commits\/first-commit$/, body: { tree: { sha: "first-tree" } } },
    { match: /\/git\/trees$/, method: "POST", status: 201, body: { sha: "new-tree" } },
    { match: /\/git\/commits$/, method: "POST", status: 201, body: { sha: "new-commit" } },
    { match: /\/git\/refs\/heads\//, method: "PATCH", body: { object: { sha: "new-commit" } } },
    { match: /./, method: "DELETE", status: 204, body: null },
  ];

  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });

    if (/\/git\/blobs$/.test(url) && method === "POST") {
      blobs += 1;
      return new Response(JSON.stringify({ sha: `blob-${blobs}` }), { status: 201 });
    }

    const rule = [...rules, ...defaults].find((r) => r.match.test(url) && (!r.method || r.method === method));
    if (!rule) throw new Error(`The test's fake GitHub had no answer for ${method} ${url}`);
    return new Response(rule.body === null ? null : JSON.stringify(rule.body), {
      status: rule.status ?? 200,
      headers: rule.headers,
    });
  };

  return {
    fetchImpl,
    calls,
    routes: () => calls.map((call) => `${call.method} ${call.url.replace("https://api.github.com", "")}`),
    treeRequest: () => calls.find((call) => /\/git\/trees$/.test(call.url))?.body,
    treePaths: (): string[] => (calls.find((call) => /\/git\/trees$/.test(call.url))?.body?.tree ?? []).map((entry: any) => entry.path),
  };
}

const temporaryDirs: string[] = [];

// A project on disk with the kinds of files that must never be uploaded.
function messyProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-test-"));
  temporaryDirs.push(dir);
  const write = (relative: string, text: string) => {
    fs.mkdirSync(path.join(dir, path.dirname(relative)), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), text);
  };

  write("server/app.py", "print('hello')\n");
  write("server/requirements.txt", "flask==3.0.0\n");
  write("server/.env", "SECRET_KEY=real-secret-value\n");
  write("server/.env.example", "SECRET_KEY=\n");
  write("server/private.pem", "-----BEGIN PRIVATE KEY-----\n");
  write("server/node_modules/left-pad/index.js", "module.exports = 1;\n");
  write("server/__pycache__/app.cpython-311.pyc", "cached\n");
  write("server/dist/bundle.js", "built\n");
  write("server/.venv/pyvenv.cfg", "home = /usr\n");
  write("client/index.html", "<p>not the backend</p>\n");
  return dir;
}

afterAll(() => {
  for (const dir of temporaryDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("repository names", () => {
  it("turns a project name into something GitHub accepts", () => {
    expect(repoSlug("My Notes App!")).toBe("my-notes-app");
    expect(repoSlug("  ???  ")).toBe("project");
    expect(repoSlug("a".repeat(60))).toHaveLength(40);
  });
});

describe("choosing what to upload", () => {
  it("skips secrets, dependencies and build output", () => {
    const paths = collectPushFiles(path.join(messyProject(), "server")).map((file) => file.path);

    expect(paths).toContain("app.py");
    expect(paths).toContain("requirements.txt");
    expect(paths).toContain(".env.example"); // A template holds no real values.
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("private.pem");
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(paths.some((p) => p.includes("__pycache__"))).toBe(false);
    expect(paths.some((p) => p.includes("dist"))).toBe(false);
    expect(paths.some((p) => p.includes(".venv"))).toBe(false);
  });

  it("finds the first file GitHub would refuse", () => {
    const files = [{ path: "app.py", size: 100 }, { path: "model.pkl", size: 200 * 1024 * 1024 }];
    expect(oversizedFile(files, 95 * 1024 * 1024)?.path).toBe("model.pkl");
    expect(oversizedFile(files, 300 * 1024 * 1024)).toBeNull();
  });
});

describe("pushProjectToGitHub", () => {
  it("creates the repo, uploads blobs, then moves the branch", async () => {
    const github = fakeGitHub();
    const result = await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl });

    expect(github.routes()).toEqual([
      "GET /user",
      "POST /user/repos",
      "GET /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/ref/heads/main",
      "GET /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/commits/first-commit",
      "POST /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/blobs",
      "POST /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/blobs",
      "POST /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/blobs",
      "POST /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/trees",
      "POST /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/commits",
      "PATCH /repos/deploy-bot/ocd-backend-flask-a1b2c3/git/refs/heads/main",
    ]);

    expect(result).toEqual({
      repoUrl: "https://github.com/deploy-bot/ocd-backend-flask-a1b2c3",
      repoName: "ocd-backend-flask-a1b2c3",
      branch: "main",
      commitSha: "new-commit",
      fileCount: 3,
    });
  });

  it("asks for a private repository that already has a first commit", async () => {
    const github = fakeGitHub();
    await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl });

    const create = github.calls.find((call) => call.url.endsWith("/user/repos"))!;
    expect(create.body.private).toBe(true);
    expect(create.body.auto_init).toBe(true);
    expect(create.body.name).toMatch(/^ocd-backend-flask-[0-9a-f]{6}$/);
  });

  it("builds on the first commit instead of replacing history", async () => {
    const github = fakeGitHub();
    await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl });

    expect(github.treeRequest().base_tree).toBe("first-tree");
    const commit = github.calls.find((call) => call.url.endsWith("/git/commits") && call.method === "POST")!;
    expect(commit.body.parents).toEqual(["first-commit"]);
    expect(commit.body.tree).toBe("new-tree");
  });

  it("uploads only the service folder, and never a secret", async () => {
    const github = fakeGitHub();
    await pushProjectToGitHub(messyProject(), "server", "messy", { ...baseOptions, fetchImpl: github.fetchImpl });

    expect(github.treePaths().sort()).toEqual([".env.example", ".gitignore", "app.py", "requirements.txt"]);
    const sent = JSON.stringify(github.calls);
    expect(sent).not.toContain("real-secret-value");
    expect(sent).not.toContain("BEGIN PRIVATE KEY");
    expect(sent).not.toContain("not the backend");
  });

  it("adds a .gitignore only when the project has none", async () => {
    const withNone = fakeGitHub();
    await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: withNone.fetchImpl });
    expect(withNone.treePaths()).toContain(".gitignore");

    const dir = messyProject();
    fs.writeFileSync(path.join(dir, "server/.gitignore"), "mine\n");
    const withOwn = fakeGitHub();
    await pushProjectToGitHub(dir, "server", "messy", { ...baseOptions, fetchImpl: withOwn.fetchImpl });
    expect(withOwn.treePaths().filter((p) => p === ".gitignore")).toHaveLength(1);
    expect(withOwn.calls.filter((call) => /\/git\/blobs$/.test(call.url))).toHaveLength(withOwn.treePaths().length);
  });

  it("retries with a new name when the name is taken", async () => {
    const github = fakeGitHub([
      { match: /\/user\/repos$/, method: "POST", status: 422, body: { message: "Repository creation failed.", errors: [{ message: "name already exists on this account" }] } },
    ]);
    // The rule above answers every create, so the third attempt gives up.
    await expect(pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl })).rejects.toThrow(/free repository name/);
    expect(github.calls.filter((call) => call.url.endsWith("/user/repos"))).toHaveLength(3);

    const names = github.calls.filter((call) => call.url.endsWith("/user/repos")).map((call) => call.body.name);
    expect(new Set(names).size).toBe(3);
  });

  it("waits for a brand-new repository to be ready", async () => {
    let seen = 0;
    const github = fakeGitHub();
    const slow: FetchLike = async (url, init) => {
      if (/\/git\/ref\/heads\//.test(url) && ++seen === 1) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return github.fetchImpl(url, init);
    };

    const result = await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: slow });
    expect(result.branch).toBe("main");
    expect(seen).toBe(2);
  });

  it("uses the organisation route when the owner isn't the bot itself", async () => {
    const github = fakeGitHub([{ match: /\/user$/, body: { login: "someone-else" } }]);
    await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, owner: "our-org", fetchImpl: github.fetchImpl });
    expect(github.routes()).toContain("POST /orgs/our-org/repos");
  });
});

describe("clear errors", () => {
  it("explains a bad token without ever printing it", async () => {
    const github = fakeGitHub([{ match: /\/user$/, status: 401, body: { message: "Bad credentials" } }]);
    const error = await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl }).catch((e: Error) => e);

    expect(String(error)).toMatch(/GITHUB_TOKEN/);
    expect(String(error)).not.toContain("test-token-value");
  });

  it("explains a rate limit and when it lifts", async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const github = fakeGitHub([
      { match: /\/user$/, status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
    ]);

    await expect(pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl })).rejects.toThrow(/rate limit was reached.*10 minute/s);
    expect(github.calls).toHaveLength(1); // No point retrying a spent budget.
  });

  it("names the file that is too big for GitHub", async () => {
    const github = fakeGitHub();
    await expect(
      pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: github.fetchImpl, maxFileBytes: 10 }),
    ).rejects.toThrow(/^app\.py is about \d+ MB\. GitHub refuses files over \d+ MB/);
    expect(github.calls).toHaveLength(0); // Refused before any upload.
  });

  it("refuses a folder outside the project", async () => {
    const github = fakeGitHub();
    await expect(pushProjectToGitHub(flask, "../secrets", "escape", { ...baseOptions, fetchImpl: github.fetchImpl })).rejects.toThrow(/isn't a folder inside the project/);
    await expect(pushProjectToGitHub(flask, "nope", "missing", { ...baseOptions, fetchImpl: github.fetchImpl })).rejects.toThrow(/isn't in this project/);
    expect(github.calls).toHaveLength(0);
  });

  it("says which setting is missing", async () => {
    await expect(pushProjectToGitHub(flask, ".", "x", { owner: "deploy-bot" })).rejects.toThrow(/GITHUB_TOKEN isn't set/);
    await expect(pushProjectToGitHub(flask, ".", "x", { token: "t", owner: "" })).rejects.toThrow(/GITHUB_OWNER isn't set/);
  });

  it("retries a GitHub server error", async () => {
    let seen = 0;
    const github = fakeGitHub();
    const flaky: FetchLike = async (url, init) => {
      if (/\/user$/.test(url) && ++seen === 1) return new Response(JSON.stringify({ message: "Server Error" }), { status: 502 });
      return github.fetchImpl(url, init);
    };

    const result = await pushProjectToGitHub(flask, ".", "backend-flask", { ...baseOptions, fetchImpl: flaky });
    expect(result.repoName).toBe("ocd-backend-flask-a1b2c3");
    expect(seen).toBe(2);
  });
});

describe("deleteRepo", () => {
  it("deletes a repository we created", async () => {
    const github = fakeGitHub();
    await deleteRepo("ocd-backend-flask-a1b2c3", { ...baseOptions, fetchImpl: github.fetchImpl });
    expect(github.routes()).toEqual(["DELETE /repos/deploy-bot/ocd-backend-flask-a1b2c3"]);
  });

  it("refuses anything that isn't a repository name", async () => {
    const github = fakeGitHub();
    await expect(deleteRepo("../../user/repos", { ...baseOptions, fetchImpl: github.fetchImpl })).rejects.toThrow(/isn't a repository name/);
    expect(github.calls).toHaveLength(0);
  });

  it("explains a missing repository and a missing scope", async () => {
    const missing = fakeGitHub([{ match: /./, method: "DELETE", status: 404, body: { message: "Not Found" } }]);
    await expect(deleteRepo("ocd-gone-1", { ...baseOptions, fetchImpl: missing.fetchImpl })).rejects.toThrow(/may already be deleted/);

    const forbidden = fakeGitHub([{ match: /./, method: "DELETE", status: 403, body: { message: "Must have admin rights" } }]);
    await expect(deleteRepo("ocd-gone-1", { ...baseOptions, fetchImpl: forbidden.fetchImpl })).rejects.toThrow(/delete_repo scope/);
  });
});
