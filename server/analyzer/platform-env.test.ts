import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { analyzeProject } from "./analyze.js";
import { isPlatformEnvVar } from "./config.js";

// Hosting platforms set some variables themselves (Render sets RENDER and
// RENDER_SERVICE_NAME, Vercel sets VERCEL_URL). The user never sets these, so
// they must not appear anywhere we tell the user what to set.

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "platform-env-test-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

beforeEach(() => { process.env.ENABLED_PLATFORMS = "vercel,render,neon"; });

function flaskProject(name: string, appCode: string, envExample?: string): string {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "requirements.txt"), "flask\ngunicorn\n");
  fs.writeFileSync(path.join(dir, "app.py"), `import os\nfrom flask import Flask\napp = Flask(__name__)\n${appCode}\n`);
  if (envExample !== undefined) fs.writeFileSync(path.join(dir, ".env.example"), envExample);
  return dir;
}

const PLATFORM_CODE = [
  'on_render = os.environ.get("RENDER")',
  'service = os.getenv("RENDER_SERVICE_NAME")',
  'external = os.environ["RENDER_EXTERNAL_URL"]',
  'preview = os.getenv("IS_PULL_REQUEST")',
  'vercel = os.getenv("VERCEL")',
  'vercel_url = os.getenv("VERCEL_URL")',
  'ci = os.getenv("CI")',
  'port = int(os.environ.get("PORT", 5000))',
  'env = os.getenv("NODE_ENV")',
].join("\n");

const PLATFORM_NAMES = ["RENDER", "RENDER_SERVICE_NAME", "RENDER_EXTERNAL_URL", "IS_PULL_REQUEST", "VERCEL", "VERCEL_URL", "CI", "PORT", "NODE_ENV"];

describe("isPlatformEnvVar", () => {
  it.each(PLATFORM_NAMES)("treats %s as set by the platform", (name) => {
    expect(isPlatformEnvVar(name)).toBe(true);
  });

  it.each(["SECRET_KEY", "DATABASE_URL", "RENDERER_MODE", "VITE_API_URL", "MY_RENDER_KEY"])("leaves %s for the user to set", (name) => {
    expect(isPlatformEnvVar(name)).toBe(false);
  });
});

describe("platform variables are never listed for the user to set", () => {
  it("keeps them out of required env vars, the explanation and the deploy order", async () => {
    const dir = flaskProject("mixed", `${PLATFORM_CODE}\nsecret = os.getenv("SECRET_KEY")`);
    const plan = await analyzeProject({ projectDir: dir, projectName: "mixed" });

    expect(plan.requiredEnvVars).toEqual(["SECRET_KEY"]);

    // Explanation steps and "Deploy in this order" are both in the explanation.
    // PORT is skipped here only because the start command rightly uses $PORT.
    const explanation = JSON.stringify(plan.explanation);
    for (const name of PLATFORM_NAMES.filter((n) => n !== "PORT")) {
      expect(explanation).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(explanation).toContain("SECRET_KEY");
  });

  it("lists nothing to set when the code reads only platform variables", async () => {
    const dir = flaskProject("only-platform", PLATFORM_CODE);
    const plan = await analyzeProject({ projectDir: dir, projectName: "only-platform" });

    expect(plan.requiredEnvVars).toEqual([]);
    expect(plan.explanation?.reasoning.some((step) => /environment variable/i.test(step.title))).toBe(false);
    expect(JSON.stringify(plan.explanation?.deploymentSteps)).not.toMatch(/\bRENDER\b|RENDER_SERVICE_NAME/);
  });

  it("ignores platform variables in a .env.example too", async () => {
    const dir = flaskProject("with-example", PLATFORM_CODE, "RENDER=\nRENDER_SERVICE_NAME=\nVERCEL_URL=\n");
    const plan = await analyzeProject({ projectDir: dir, projectName: "with-example" });

    expect(plan.requiredEnvVars).toEqual([]);
  });

  it("doesn't warn that a platform variable is missing from .env.example", async () => {
    const dir = flaskProject("missing-from-example", `${PLATFORM_CODE}\nsecret = os.getenv("SECRET_KEY")`, "OTHER=\n");
    const plan = await analyzeProject({ projectDir: dir, projectName: "missing-from-example" });

    const missing = (plan.readiness?.findings ?? []).filter((finding) => finding.checkId === "env-vars").map((finding) => finding.title);
    expect(missing.some((title) => title.startsWith("SECRET_KEY"))).toBe(true);
    expect(missing.some((title) => PLATFORM_NAMES.some((name) => title.startsWith(`${name} `)))).toBe(false);
  });
});

describe("the plan records which platforms are switched on", () => {
  it("lists exactly the enabled platforms", async () => {
    process.env.ENABLED_PLATFORMS = "render";
    const dir = flaskProject("enabled", "");
    const plan = await analyzeProject({ projectDir: dir, projectName: "enabled" });

    expect(plan.enabledPlatforms).toEqual(["render"]);
    expect(plan.supported).toBe(true);
  });
});
