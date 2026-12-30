import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { PlanSchema, ReadinessSchema, type Finding } from "../../../shared/plan.js";
import { analyzeProject } from "../analyze.js";
import { collectEvidence } from "../evidence.js";
import { scanProject } from "../scan.js";
import { fallbackVariable } from "./checks/hardcoded-localhost.js";
import { largeFiles } from "./checks/index.js";
import { CHECKS, runReadiness } from "./index.js";
import { buildVerdict } from "./verdict.js";

const projects = path.resolve(import.meta.dirname, "../../../test-projects");

function readinessOf(name: string) {
  const dir = path.join(projects, name);
  const scan = scanProject(dir);
  const readiness = runReadiness(scan, collectEvidence(scan, name));
  expect(ReadinessSchema.safeParse(readiness).success).toBe(true);
  return readiness;
}

const from = (findings: Finding[], checkId: string) => findings.filter((finding) => finding.checkId === checkId);

beforeEach(() => { process.env.ENABLED_PLATFORMS = "vercel,render,neon"; });

describe("every check fires on its own fixture", () => {
  it("hardcoded-localhost: finds the call and ignores comments and vite config", () => {
    const { findings, verdict, score } = readinessOf("broken-localhost");
    const found = from(findings, "hardcoded-localhost");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "src/api.js", line: 3 });
    expect(found[0].evidence).toContain("http://localhost:5000/api/items");
    expect(found[0].fix).toContain("environment variable");
    expect(verdict).toBe("not_ready");
    expect(score).toBe(75);
  });

  it("hardcoded-localhost: a deploy-ready project with localhost only in .env.example is ready", () => {
    const { findings, verdict, score } = readinessOf("deploy-check");

    expect(findings.filter((finding) => finding.severity === "blocker")).toEqual([]);
    expect(verdict).toBe("ready");
    expect(score).toBeGreaterThanOrEqual(95);
    expect(from(findings, "hardcoded-localhost")).toMatchObject([
      { severity: "info", file: "client/.env.example", line: 2, title: "Set VITE_API_URL to your deployed backend link when deploying" },
    ]);
  });

  it("hardcoded-localhost: notes-app's hardcoded URL in client/src/api.js is still a blocker", () => {
    const found = from(readinessOf("notes-app").findings, "hardcoded-localhost");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "client/src/api.js", line: 3, title: "Frontend code calls http://localhost:5000" });
  });

  it("hardcoded-localhost: a default after an env variable is only a warning", () => {
    const { findings, verdict } = readinessOf("localhost-fallback");
    const found = from(findings, "hardcoded-localhost");

    expect(found).toMatchObject([
      { severity: "warning", file: "src/main.jsx", line: 3, fix: "Set VITE_API_URL on the host to your deployed backend URL." },
    ]);
    expect(verdict).toBe("ready_with_warnings");
  });

  it("hardcoded-localhost: recognises the fallback patterns in JavaScript and Python", () => {
    expect(fallbackVariable('const url = import.meta.env.VITE_API_URL || "http://localhost:3000";')).toBe("VITE_API_URL");
    expect(fallbackVariable("const url = process.env.API_URL ?? 'http://127.0.0.1:5000';")).toBe("API_URL");
    expect(fallbackVariable('const url = process.env["API_URL"] || `http://localhost:5000`;')).toBe("API_URL");
    expect(fallbackVariable('API = os.environ.get("API_URL", "http://localhost:8000")')).toBe("API_URL");
    expect(fallbackVariable("API = os.getenv('API_URL', 'http://localhost:8000')")).toBe("API_URL");
    expect(fallbackVariable('fetch("http://localhost:5000/api")')).toBeNull();
    expect(fallbackVariable('const url = "http://localhost:3000" || import.meta.env.VITE_API_URL;')).toBeNull();
  });

  it("hardcoded-localhost: localhost in docs, tests, package.json or .env.example is never a blocker", () => {
    const { findings, verdict, score } = readinessOf("localhost-docs-only");
    const found = from(findings, "hardcoded-localhost");

    expect(found).toMatchObject([{ severity: "info", file: ".env.example", line: 2 }]);
    expect(verdict).toBe("ready");
    expect(score).toBe(100);
  });

  it("hardcoded-localhost: the example env variable reaches the Env variables list", async () => {
    const plan = await analyzeProject({
      projectDir: path.join(projects, "localhost-docs-only"),
      projectName: "localhost-docs-only",
      createMessage: null,
    });
    expect(plan.requiredEnvVars).toContain("VITE_API_URL");
  });

  it("import-case: finds an import that only matches when capitals are ignored", () => {
    const found = from(readinessOf("broken-import-case").findings, "import-case");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "src/main.jsx", line: 1 });
    expect(found[0].evidence).toContain("src/Button.jsx");
  });

  it("missing-dependency: reports only the packages that aren't installed", () => {
    const found = from(readinessOf("broken-missing-dep").findings, "missing-dependency");

    // react is installed, node:fs is built in, @/lib/util is an alias,
    // and the type-only import disappears at build time.
    expect(found.map((finding) => finding.title)).toHaveLength(2);
    expect(found.map((finding) => finding.title).join(" | ")).toContain("axios");
    expect(found.map((finding) => finding.title).join(" | ")).toContain("@scope/thing");
    expect(found.every((finding) => finding.severity === "blocker")).toBe(true);
    expect(found[0].fix).toContain("npm install");
  });

  it("build-script: reports a frontend with nothing to build it", () => {
    const found = from(readinessOf("broken-build-script").findings, "build-script");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "package.json" });
    expect(found[0].title).toContain("no build script");
  });

  it("env-vars: a blocker for the wrong mechanism, a warning for a missing entry", () => {
    const { findings, verdict, score } = readinessOf("broken-env-prefix");
    const found = from(findings, "env-vars");

    const blocker = found.find((finding) => finding.severity === "blocker");
    expect(blocker).toMatchObject({ file: "src/config.js", line: 1 });
    expect(blocker?.title).toContain("process.env.API_URL");

    const warning = found.find((finding) => finding.severity === "warning");
    expect(warning?.title).toContain("VITE_MISSING");

    // VITE_TITLE is spelled right and listed in .env.example, so it is silent.
    expect(found.some((finding) => finding.title.includes("VITE_TITLE"))).toBe(false);
    expect(verdict).toBe("not_ready");
    expect(score).toBe(70);
  });

  it("spa-refresh-404: warns, and says it can fix it", () => {
    const { findings, verdict, score } = readinessOf("broken-spa-routes");
    const found = from(findings, "spa-refresh-404");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "warning", autoFixable: true });
    expect(found[0].fix).toContain("vercel.json");
    expect(verdict).toBe("ready_with_warnings");
    expect(score).toBe(95);
  });

  it("machine-paths: finds a path from one laptop", () => {
    const found = from(readinessOf("broken-machine-path").findings, "machine-paths");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "src/data.js", line: 1 });
    expect(found[0].evidence).toContain("C:\\Users\\kshitij");
  });

  it("hardcoded-port: finds a server that ignores PORT", () => {
    const { findings, verdict } = readinessOf("broken-hardcoded-port");
    const found = from(findings, "hardcoded-port");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "server.js", line: 8 });
    expect(found[0].title).toContain("5000");
    expect(found[0].fix).toContain("process.env.PORT");
    expect(verdict).toBe("not_ready");
  });

  it("missing-prod-server: notices the start command's server isn't installed", () => {
    const found = from(readinessOf("broken-missing-prod-server").findings, "missing-prod-server");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "requirements.txt" });
    expect(found[0].title).toContain("gunicorn");
  });

  it("cors-localhost: finds an allowed origin that only exists locally", () => {
    const found = from(readinessOf("broken-cors-localhost").findings, "cors-localhost");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "main.py", line: 8 });
    expect(found[0].fix).toContain("FRONTEND_URL");
  });

  it("local-storage: warns about a SQLite file, once per file", () => {
    const { findings, verdict, score } = readinessOf("broken-local-storage");
    const found = from(findings, "local-storage");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "warning", file: "app.py" });
    expect(found[0].fix).toContain("Neon");
    expect(verdict).toBe("ready_with_warnings");
    expect(score).toBe(95);
  });

  it("frontend-api-url: fires only when the frontend really calls an API", () => {
    const found = from(readinessOf("broken-frontend-api-url").findings, "frontend-api-url");

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "blocker", file: "client/src/api.js", line: 3 });
    expect(found[0].fix).toContain("VITE_API_URL");

    // The full-stack fixture's frontend never calls the backend, so asking it
    // for an API URL would be a false positive.
    expect(from(readinessOf("fullstack-express").findings, "frontend-api-url")).toEqual([]);
  });

  it("large-files: blocks what GitHub refuses and warns about big models", () => {
    // Sizes are faked, because a real 96 MB fixture doesn't belong in the repo.
    const sized = (files: { path: string; size: number }[]) =>
      largeFiles.run({
        scan: { root: ".", files, dirs: new Set(["."]), byPath: new Set(files.map((f) => f.path)) },
        evidence: { apps: [] },
        files: [],
      } as never);

    const blocked = sized([{ path: "data/dump.csv", size: 96 * 1024 * 1024 }]);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ severity: "blocker", file: "data/dump.csv" });

    const warned = sized([{ path: "model.pkl", size: 60 * 1024 * 1024 }]);
    expect(warned).toHaveLength(1);
    expect(warned[0].severity).toBe("warning");

    // A small model and an ordinary large-ish file are both fine.
    expect(sized([{ path: "model.pkl", size: 1024 }, { path: "notes.md", size: 40 * 1024 * 1024 }])).toEqual([]);
  });
});

describe("a healthy project stays silent", () => {
  it("every check returns nothing for react-basic", () => {
    const dir = path.join(projects, "react-basic");
    const scan = scanProject(dir);
    const context = { scan, evidence: collectEvidence(scan, "react-basic") };

    for (const check of CHECKS) {
      expect(runReadiness(context.scan, context.evidence, [check]).findings, `check ${check.id}`).toEqual([]);
    }
  });

  it("react-basic is ready with a perfect score", () => {
    expect(readinessOf("react-basic")).toMatchObject({ verdict: "ready", score: 100, findings: [] });
  });

  it("a clean full-stack project is ready too", () => {
    // Its backend reads process.env, which is correct there, and PORT comes
    // from the host, so neither is a finding.
    expect(readinessOf("fullstack-express")).toMatchObject({ verdict: "ready", score: 100 });
  });

  it("plain HTML needs no build script", () => {
    expect(readinessOf("html-basic").findings).toEqual([]);
  });
});

describe("the verdict", () => {
  const finding = (severity: Finding["severity"]): Finding =>
    ({ checkId: "test", severity, title: "t", fix: "f", autoFixable: false });

  it("turns findings into a verdict and a score", () => {
    expect(buildVerdict([])).toEqual({ verdict: "ready", score: 100 });
    expect(buildVerdict([finding("info")])).toEqual({ verdict: "ready", score: 100 });
    expect(buildVerdict([finding("warning")])).toEqual({ verdict: "ready_with_warnings", score: 95 });
    expect(buildVerdict([finding("blocker"), finding("warning")])).toEqual({ verdict: "not_ready", score: 70 });
  });

  it("never drops below zero", () => {
    expect(buildVerdict(Array.from({ length: 9 }, () => finding("blocker")))).toEqual({ verdict: "not_ready", score: 0 });
  });
});

describe("readiness reaches the plan", () => {
  it("is included in every analysis, with no AI", async () => {
    const plan = await analyzeProject({
      projectDir: path.join(projects, "react-custom-output"),
      projectName: "react-custom-output",
      createMessage: null,
    });

    expect(PlanSchema.safeParse(plan).success).toBe(true);
    expect(plan.readiness?.verdict).toBe("not_ready");
    expect(plan.readiness?.findings.map((finding) => finding.checkId)).toContain("hardcoded-localhost");
    expect(plan.analysis.inputTokens).toBe(0);
    // The older warning text still works, so nothing downstream changes.
    expect(plan.warnings.join()).toContain("localhost");
  });

  it("worst findings come first", async () => {
    const { findings } = readinessOf("broken-env-prefix");
    const order = findings.map((finding) => finding.severity);
    expect(order.indexOf("blocker")).toBeLessThan(order.indexOf("warning"));
  });
});
