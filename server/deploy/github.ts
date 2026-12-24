import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSafeRelativePath } from "../analyzer/commands.js";
import { LIMITS } from "../analyzer/config.js";
import { scanProject } from "../analyzer/scan.js";

// Render can only deploy from a Git repository, never from a zip. So we push
// the backend folder to a private repository on a hidden bot account and point
// Render at that. The user never sees this step.
const API_BASE = "https://api.github.com";
const USER_AGENT = "one-click-deploy";
const DEFAULT_PREFIX = "ocd-";

// Written into the pushed repo when the project has no .gitignore, so a later
// commit can't add secrets or dependencies either.
const DEFAULT_GITIGNORE = [
  "node_modules/",
  "__pycache__/",
  "venv/",
  ".venv/",
  "dist/",
  "build/",
  ".env",
  ".env.*",
  "!.env.example",
  "*.log",
  "",
].join("\n");

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type GitHubOptions = {
  token?: string;
  owner?: string;
  repoPrefix?: string;
  fetchImpl?: FetchLike;
  // Lowered by tests so a small fixture can stand in for a huge file.
  maxFileBytes?: number;
  retryDelayMs?: number;
  // Files we generated rather than read from the project, such as a Dockerfile.
  // They are added last, so they win over a file of the same name.
  extraFiles?: { path: string; content: string }[];
  // Updating a project pushes to the repository it already has.
  existingRepo?: { name: string; branch: string };
};

export type PushFile = { path: string; size: number };

export type PushResult = {
  repoUrl: string;
  repoName: string;
  branch: string;
  commitSha: string;
  fileCount: number;
};

type Settings = Required<Omit<GitHubOptions, "repoPrefix" | "extraFiles" | "existingRepo">> & {
  prefix: string;
  extraFiles: { path: string; content: string }[];
};

type ApiResponse = { status: number; ok: boolean; body: any; headers: Headers };

function settings(options: GitHubOptions): Settings {
  const token = options.token ?? process.env.GITHUB_TOKEN ?? "";
  const owner = options.owner ?? process.env.GITHUB_OWNER ?? "";
  if (!token) throw new Error("GITHUB_TOKEN isn't set, so we can't create the repository Render deploys from. Add it to .env.");
  if (!owner) throw new Error("GITHUB_OWNER isn't set, so we don't know which account should own the repository. Add it to .env.");

  const prefix = (options.repoPrefix ?? process.env.GITHUB_REPO_PREFIX ?? DEFAULT_PREFIX)
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");

  return {
    token,
    owner,
    prefix: prefix || DEFAULT_PREFIX,
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
    maxFileBytes: options.maxFileBytes ?? LIMITS.pushFileBytes,
    retryDelayMs: options.retryDelayMs ?? 1_000,
    extraFiles: options.extraFiles ?? [],
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rateLimited(result: ApiResponse): boolean {
  if (result.status === 429) return true;
  return result.status === 403 && (result.headers.get("x-ratelimit-remaining") === "0" || result.headers.has("retry-after"));
}

// Retrying only helps for a server error or a short secondary rate limit. When
// the hourly budget is spent, waiting a second changes nothing.
function worthRetrying(result: ApiResponse): boolean {
  if (result.status >= 500) return true;
  return rateLimited(result) && result.headers.get("x-ratelimit-remaining") !== "0";
}

function resetHint(result: ApiResponse): string {
  const retryAfter = Number(result.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return `Try again in about ${Math.ceil(retryAfter / 60)} minute(s).`;

  const reset = Number(result.headers.get("x-ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return "Try again shortly.";
  const minutes = Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60_000));
  return `The limit resets in about ${minutes} minute(s).`;
}

// Every error message here is shown to the user, so it never carries the token
// or any header.
function fail(result: ApiResponse, action: string): never {
  const detail = String(result.body?.message ?? "").slice(0, 200);
  const said = detail ? ` GitHub said: ${detail}` : "";

  if (result.status === 401) {
    throw new Error("GitHub rejected the token. Check GITHUB_TOKEN in .env: it may be wrong, expired, or missing the repo scope.");
  }
  if (rateLimited(result)) {
    throw new Error(`GitHub's rate limit was reached while ${action}. ${resetHint(result)}`);
  }
  if (result.status === 403) {
    throw new Error(`GitHub refused this account permission while ${action}. The token probably needs the repo scope.${said}`);
  }
  if (result.status === 404) {
    throw new Error(`GitHub couldn't find what we asked for while ${action}. Check that GITHUB_OWNER in .env names a real account the token can use.`);
  }
  throw new Error(`GitHub returned ${result.status} while ${action}.${said}`);
}

async function request(s: Settings, route: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResponse> {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await s.fetchImpl(`${API_BASE}${route}`, {
        method: init.method ?? "GET",
        headers: {
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": USER_AGENT,
          "x-github-api-version": "2022-11-28",
          authorization: `Bearer ${s.token}`,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
    } catch {
      throw new Error("We couldn't reach GitHub. Check your internet connection and try again.");
    }

    const text = await response.text().catch(() => "");
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }

    const result: ApiResponse = { status: response.status, ok: response.ok, body, headers: response.headers };
    if (result.ok || attempt >= 3 || !worthRetrying(result)) return result;
    await sleep(s.retryDelayMs * attempt);
  }
}

// "My Notes App!" becomes "my-notes-app", because GitHub only accepts letters,
// numbers, dots, hyphens and underscores in a repository name.
export function repoSlug(projectName: string): string {
  const slug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "project";
}

// The files we are willing to upload. scanProject already skips node_modules,
// .git, dist, build, .next, __pycache__, venv, .venv, symlinks and every file
// isSecretFile recognises, so secrets can't reach GitHub.
export function collectPushFiles(root: string): PushFile[] {
  return scanProject(root).files;
}

export function oversizedFile(files: PushFile[], maxBytes: number): PushFile | null {
  return files.find((file) => file.size > maxBytes) ?? null;
}

async function authenticatedLogin(s: Settings): Promise<string> {
  const result = await request(s, "/user");
  if (!result.ok) fail(result, "checking the GitHub token");
  return String(result.body?.login ?? "");
}

function nameTaken(body: any): boolean {
  const messages = [String(body?.message ?? ""), ...(Array.isArray(body?.errors) ? body.errors.map((e: any) => String(e?.message ?? "")) : [])];
  return messages.some((message) => /already exists/i.test(message));
}

type NewRepo = { name: string; full_name: string; html_url: string; default_branch?: string };

// auto_init: true matters. The Git Data API can't build on an empty repository,
// because there is no first commit to attach a new one to.
async function createRepo(s: Settings, projectName: string, login: string): Promise<NewRepo> {
  const route = login.toLowerCase() === s.owner.toLowerCase() ? "/user/repos" : `/orgs/${encodeURIComponent(s.owner)}/repos`;
  const slug = repoSlug(projectName);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const name = `${s.prefix}${slug}-${crypto.randomBytes(3).toString("hex")}`;
    const result = await request(s, route, {
      method: "POST",
      body: { name, private: true, auto_init: true, description: "Created by One-Click Deploy. Safe to delete." },
    });

    if (result.ok) return result.body as NewRepo;
    if (result.status === 422 && nameTaken(result.body)) {
      if (attempt < 3) continue;
      throw new Error("Couldn't find a free repository name on GitHub after three tries. Try again.");
    }
    fail(result, "creating the repository");
  }

  throw new Error("Couldn't find a free repository name on GitHub after three tries. Try again.");
}

async function findRepo(s: Settings, name: string): Promise<NewRepo> {
  const result = await request(s, `/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(name)}`);
  if (result.status === 404) throw new Error("The stored copy of this backend is gone, so it can't be updated. Deploy it as a new project instead.");
  if (!result.ok) fail(result, "opening the project's repository");
  return result.body as NewRepo;
}

// The commit auto_init made, plus the tree it points at. The new commit hangs
// off this one, so the repository keeps a sensible history.
async function headCommit(s: Settings, fullName: string, branch: string): Promise<{ commitSha: string; treeSha: string }> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const ref = await request(s, `/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`);

    if (ref.ok) {
      const commitSha = String(ref.body?.object?.sha ?? "");
      const commit = await request(s, `/repos/${fullName}/git/commits/${commitSha}`);
      if (!commit.ok) fail(commit, "reading the repository's first commit");
      return { commitSha, treeSha: String(commit.body?.tree?.sha ?? "") };
    }

    // GitHub can take a moment to finish preparing a brand-new repository.
    if (ref.status !== 404 || attempt === 5) fail(ref, "reading the repository's first commit");
    await sleep(s.retryDelayMs);
  }

  throw new Error("GitHub didn't finish preparing the new repository in time. Try again.");
}

async function createBlob(s: Settings, fullName: string, content: Buffer): Promise<string> {
  const result = await request(s, `/repos/${fullName}/git/blobs`, {
    method: "POST",
    body: { content: content.toString("base64"), encoding: "base64" },
  });
  if (!result.ok) fail(result, "uploading the project files");
  return String(result.body?.sha ?? "");
}

/**
 * Creates a private repository on the bot account (or reuses the project's own)
 * and uploads one folder of the uploaded project into it. Returns the
 * repository Render should deploy from.
 */
export async function pushProjectToGitHub(
  projectDir: string,
  rootDirectory: string,
  projectName: string,
  options: GitHubOptions = {},
): Promise<PushResult> {
  const s = settings(options);

  if (!isSafeRelativePath(rootDirectory)) {
    throw new Error(`"${rootDirectory}" isn't a folder inside the project, so we won't push it.`);
  }

  const root = path.join(projectDir, rootDirectory);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`The folder "${rootDirectory}" isn't in this project, so there's nothing to push.`);
  }

  const files = collectPushFiles(root);
  if (files.length === 0) {
    throw new Error(`The folder "${rootDirectory}" has no files we can deploy.`);
  }
  if (files.length > LIMITS.pushFiles) {
    throw new Error(`This folder has ${files.length} files, and we only deploy up to ${LIMITS.pushFiles}. Remove what isn't needed to run the server.`);
  }

  const tooBig = oversizedFile(files, s.maxFileBytes);
  if (tooBig) {
    const sizeMb = Math.round(tooBig.size / (1024 * 1024));
    const limitMb = Math.round(s.maxFileBytes / (1024 * 1024));
    throw new Error(`${tooBig.path} is about ${sizeMb} MB. GitHub refuses files over ${limitMb} MB, so this project can't be deployed as it is. Remove that file or load it from somewhere else at runtime.`);
  }

  const login = await authenticatedLogin(s);
  const existing = options.existingRepo;
  const repo = existing ? await findRepo(s, existing.name) : await createRepo(s, projectName, login);
  const branch = existing?.branch || repo.default_branch || "main";
  const head = await headCommit(s, repo.full_name, branch);

  const tree: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
  for (const file of files) {
    const sha = await createBlob(s, repo.full_name, fs.readFileSync(path.join(root, file.path)));
    tree.push({ path: file.path, mode: "100644", type: "blob", sha });
  }

  // Files we generated, such as the Dockerfile, which aren't on disk. A tree
  // can't list the same path twice, so ours replaces the project's copy.
  for (const extra of s.extraFiles) {
    if (!isSafeRelativePath(extra.path)) throw new Error(`We won't push "${extra.path}".`);
    const sha = await createBlob(s, repo.full_name, Buffer.from(extra.content, "utf8"));
    const index = tree.findIndex((entry) => entry.path === extra.path);
    const entry = { path: extra.path, mode: "100644" as const, type: "blob" as const, sha };
    if (index === -1) tree.push(entry);
    else tree[index] = entry;
  }

  const written = new Set(tree.map((entry) => entry.path));
  if (!written.has(".gitignore")) {
    const sha = await createBlob(s, repo.full_name, Buffer.from(DEFAULT_GITIGNORE, "utf8"));
    tree.push({ path: ".gitignore", mode: "100644", type: "blob", sha });
  }

  const newTree = await request(s, `/repos/${repo.full_name}/git/trees`, {
    method: "POST",
    // Without a base, the new list replaces the old one, so a file removed from
    // the new zip is removed from the repository too.
    body: existing ? { tree } : { base_tree: head.treeSha, tree },
  });
  if (!newTree.ok) fail(newTree, "building the file list");

  const commit = await request(s, `/repos/${repo.full_name}/git/commits`, {
    method: "POST",
    body: { message: `Deploy ${projectName}`, tree: String(newTree.body?.sha ?? ""), parents: [head.commitSha] },
  });
  if (!commit.ok) fail(commit, "saving the commit");

  const commitSha = String(commit.body?.sha ?? "");
  const moved = await request(s, `/repos/${repo.full_name}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: "PATCH",
    body: { sha: commitSha, force: false },
  });
  if (!moved.ok) fail(moved, `updating the ${branch} branch`);

  return { repoUrl: repo.html_url, repoName: repo.name, branch, commitSha, fileCount: tree.length };
}

/** Deletes a bridge repository. Used by the test CLI and later by cleanup. */
export async function deleteRepo(repoName: string, options: GitHubOptions = {}): Promise<void> {
  const s = settings(options);
  if (!/^[A-Za-z0-9._-]+$/.test(repoName)) {
    throw new Error(`"${repoName}" isn't a repository name, so we won't send it to GitHub.`);
  }

  const result = await request(s, `/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(repoName)}`, { method: "DELETE" });
  if (result.ok) return;

  if (result.status === 404) {
    throw new Error(`GitHub has no repository called ${repoName} under ${s.owner}. It may already be deleted.`);
  }
  if (result.status === 403) {
    throw new Error(`GitHub wouldn't let us delete ${repoName}. The token needs the delete_repo scope.`);
  }
  fail(result, `deleting ${repoName}`);
}
