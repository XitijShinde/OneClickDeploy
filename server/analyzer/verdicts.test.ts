import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlanSchema, type Plan } from "../../shared/plan.js";
import { CHECK_NAMES, checkSummary } from "../../client/src/lib/checks.js";
import { EMPTY_ANALYSIS_FOR_TESTS, canPressDeploy } from "./verdicts.helpers.js";
import { badgeFor, deployPlanOf, missingRequired } from "../../client/src/lib/plan.js";
import { screenOf } from "../../client/src/lib/screen.js";
import { splitEnvVars } from "../deploy/deployAll.js";
import { deployRefusal } from "../deploy/routes.js";
import { readFiles, CodeBudget } from "./ai/context.js";
import { askAi } from "./ai/recommend.js";
import { analyzeProject } from "./analyze.js";
import { isAllowedCommand, missingFor } from "./commands.js";
import { isSecretFile } from "./config.js";
import { collectEvidence } from "./evidence.js";
import { appVariable, inspectModel, pythonVersionFor } from "./python.js";
import { CHECKS } from "./readiness/index.js";
import { readSavedPlan, savePlan } from "./savedPlan.js";
import { decodeText, scanProject } from "./scan.js";
import { staticFolders } from "./servedFrontend.js";

// Four real repositories got the wrong verdict. Each has a small fixture here
// that copies the pattern, and every test follows it to the Deploy button.

const projects = path.resolve(import.meta.dirname, "../../test-projects");

async function planAt(projectDir: string): Promise<Plan> {
  const plan = await analyzeProject({ projectDir, projectName: path.basename(projectDir), provider: null });
  expect(PlanSchema.safeParse(plan).success).toBe(true);
  return plan;
}
const planOf = (name: string) => planAt(path.join(projects, name));
const blockers = (plan: Plan) => plan.readiness!.findings.filter((finding) => finding.severity === "blocker").map((finding) => finding.checkId);
const finding = (plan: Plan, id: string) => plan.readiness!.findings.find((item) => item.checkId === id);
const status = (plan: Plan, id: string) => plan.readiness!.checks!.find((check) => check.id === id)?.status;

let tempDirs: string[] = [];
function projectWith(files: Record<string, string | Buffer>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-"));
  tempDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
beforeEach(() => { process.env.ENABLED_PLATFORMS = "vercel,render,neon"; });
afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("a FastAPI model app with a UTF-16 requirements.txt", () => {
  it("is one Render Python service, ready, with Deploy on", async () => {
    const plan = await planOf("python-fastapi-utf16");
    expect(plan.services).toHaveLength(1);
    expect(plan.services[0]).toMatchObject({
      role: "backend",
      platform: "render",
      runtime: "python",
      installCommand: "pip install -r requirements.txt",
      startCommand: "uvicorn app:app --host 0.0.0.0 --port $PORT",
      fixedEnv: [{ key: "PYTHON_VERSION", value: "3.12.8" }],
    });
    expect(plan.readiness).toMatchObject({ verdict: "ready", score: 100, findings: [] });
    expect(canPressDeploy(plan)).toBe(true);
    expect(badgeFor(plan, true)).toBe("Ready to deploy");
    expect(deployRefusal(plan)).toBeNull();
  });

  it("doesn't count npm checks as passed, and does run the Python ones", async () => {
    const plan = await planOf("python-fastapi-utf16");
    for (const id of ["missing-dependency", "build-script", "spa-refresh-404", "frontend-api-url", "env-file"]) expect(status(plan, id), id).toBe("not_applicable");
    for (const id of ["python-requirements", "python-imports", "python-app", "missing-prod-server"]) expect(status(plan, id), id).toBe("pass");
    const { passed, total } = checkSummary(plan.readiness);
    expect(passed).not.toContain("missing-dependency");
    expect(passed).toHaveLength(total);
    expect(total).toBeLessThan(CHECKS.length);
  });

  it("reads every way Windows and Linux save a text file", () => {
    const text = "fastapi==0.118.0\n";
    expect(decodeText(Buffer.from(text))).toBe(text);
    expect(decodeText(Buffer.from(`\ufeff${text}`))).toBe(text);
    expect(decodeText(Buffer.from(`\ufeff${text}`, "utf16le"))).toBe(text);
    expect(decodeText(Buffer.from(`\ufeff${text}`, "utf16le").swap16())).toBe(text);
  });

  it("removes a secret from a UTF-16 file before an AI sees it", () => {
    const dir = projectWith({ "app.py": Buffer.from('\ufeffOPENAI_API_KEY = "sk-abcdefghijklmnopqrstuvwxyz123456"\n', "utf16le") });
    const sent = JSON.stringify(readFiles(scanProject(dir), ["app.py"], new CodeBudget(), new Set()));
    expect(sent).toContain("OPENAI_API_KEY");
    expect(sent.replaceAll("\\u0000", "")).not.toContain("abcdefghijklmnop");
  });
});

describe("finding the app and its Python version", () => {
  it("only accepts an app a server can import", () => {
    expect(appVariable("api: FastAPI = FastAPI()", "fastapi")).toBe("api");
    expect(appVariable("def create_app():\n    app = Flask(__name__)\n    return app", "flask")).toBe("create_app()");
    expect(appVariable("def main():\n    app = FastAPI()", "fastapi")).toBeNull();
  });

  it("finds an app with an unusual file name, or one folder down", async () => {
    const odd = await planAt(projectWith({ "requirements.txt": "flask\ngunicorn\n", "website.py": "from flask import Flask\nsite = Flask(__name__)\n" }));
    expect(odd.services[0].startCommand).toBe("gunicorn website:site --bind 0.0.0.0:$PORT");
    const nested = await planAt(projectWith({ "requirements.txt": "fastapi\nuvicorn\n", "app/__init__.py": "", "app/main.py": "from fastapi import FastAPI\napp = FastAPI()\n" }));
    expect(nested.services[0].startCommand).toBe("uvicorn app.main:app --host 0.0.0.0 --port $PORT");
  });

  it("picks a version the pinned packages have builds for", () => {
    const version = (files: Record<string, string>) => pythonVersionFor(scanProject(projectWith(files)), ".");
    expect(version({ "requirements.txt": "flask\n" })).toBe("3.12.8");
    expect(version({ "requirements.txt": "numpy==1.24.3\npandas==2.0.3\n" })).toBe("3.11.11");
    expect(version({ "requirements.txt": "scikit-learn==0.23.2\n" })).toBe("3.8.20");
    expect(version({ "runtime.txt": "python-3.10.4", "requirements.txt": "flask\n" })).toBe("3.10.4");
    expect(version({ ".python-version": "3.11", "requirements.txt": "flask\n" })).toBeNull();
  });

  it("keeps the version a render.yaml asks for", async () => {
    const plan = await planOf("ai-streamlit");
    expect(plan.services[0].fixedEnv?.filter((item) => item.key === "PYTHON_VERSION")).toHaveLength(1);
  });
});

describe("Express serving the built website", () => {
  it("is one Render service that builds and serves both parts", async () => {
    const plan = await planOf("express-serves-frontend");
    expect(plan.services).toHaveLength(1);
    expect(plan.services[0]).toMatchObject({
      role: "backend",
      platform: "render",
      rootDirectory: ".",
      installCommand: "npm install --include=dev",
      buildCommand: "npm run build",
      startCommand: "npm start",
    });
    expect(plan.projectType).toBe("fullstack");
    expect(plan.readiness).toMatchObject({ verdict: "ready", findings: [] });
    expect(status(plan, "frontend-api-url")).toBe("not_applicable");
    expect(plan.recommendation.reasons.join()).toContain("nothing goes to Vercel");
    expect(plan.renderYaml).toContain("npm install --include=dev && npm run build");
  });

  it("asks for MONGO_URI, never for Vercel, and unlocks Deploy once it's typed", async () => {
    const plan = await planOf("express-serves-frontend");
    expect(plan.mustSetEnvVars).toEqual(["MONGO_URI"]);
    expect(canPressDeploy(plan)).toBe(false);
    expect(badgeFor(plan, false)).toBe("Almost ready");
    expect(deployPlanOf(plan, false, ["MONGO_URI"]).reason).toContain("MONGO_URI");
    expect(canPressDeploy(plan, { MONGO_URI: "mongodb+srv://example" })).toBe(true);
  });

  it("passes public settings to the one service that builds the website", async () => {
    const joined = await planOf("express-serves-frontend");
    expect(splitEnvVars(joined, { VITE_TITLE: "Shop" }).backend).toEqual({ VITE_TITLE: "Shop" });
    const separate = await planOf("deploy-check");
    expect(splitEnvVars(separate, { VITE_TITLE: "Shop" }).backend).toEqual({});
  });

  it("reads the folder however it's written", () => {
    expect(staticFolders('app.use(express.static("client/build"))')).toEqual(["client/build"]);
    expect(staticFolders('app.use(express.static(path.join(__dirname, "..", "client", "dist")))')).toEqual(["client/dist"]);
    expect(staticFolders('const site = path.resolve(__dirname, "../client/dist");\napp.use(express.static(site));')).toEqual(["client/dist"]);
    expect(staticFolders('// app.use(express.static("client/dist"))')).toEqual([]);
  });

  const parts = (root: Record<string, unknown>, server: string) => ({
    "package.json": JSON.stringify(root),
    "server/package.json": JSON.stringify({ scripts: { start: "node index.js" }, dependencies: { express: "4" } }),
    "server/index.js": server,
    "client/package.json": JSON.stringify({ scripts: { build: "vite build" }, dependencies: { react: "18" }, devDependencies: { vite: "5" } }),
    "client/src/main.jsx": 'fetch("/api/items");\n',
  });
  const serves = 'app.use(express.static(path.join(__dirname, "../client/dist")));\napp.listen(process.env.PORT);\n';

  it("works from the root when its scripts run both folders", async () => {
    const plan = await planAt(projectWith(parts({ scripts: { build: "npm install --prefix server && npm install --prefix client && npm run build --prefix client", start: "npm start --prefix server" } }, serves)));
    expect(plan.services).toHaveLength(1);
    expect(plan.services[0]).toMatchObject({ rootDirectory: ".", startCommand: "npm start" });
  });

  it("stays blocked when nothing builds the website, or the server doesn't serve it", async () => {
    const neverBuilt = await planAt(projectWith(parts({}, serves)));
    expect(neverBuilt.services).toHaveLength(2);
    expect(blockers(neverBuilt)).toContain("frontend-api-url");

    const uploads = await planAt(projectWith(parts({ scripts: { build: "npm run build --prefix client", start: "node server/index.js" } }, 'app.use(express.static("uploads"));\napp.listen(process.env.PORT);\n')));
    expect(uploads.services).toHaveLength(2);
    expect(blockers(uploads)).toContain("frontend-api-url");
  });
});

describe("a start script that needs a private file", () => {
  it("keeps the backend address blocker, with every line to change", async () => {
    const plan = await planOf("node-env-file");
    expect(blockers(plan)).toEqual(["frontend-api-url"]);
    expect(finding(plan, "frontend-api-url")).toMatchObject({ file: "client/src/records.js", line: 2, evidence: "client/src/records.js lines 2, 7" });
    expect(finding(plan, "frontend-api-url")!.fix).toContain("${import.meta.env.VITE_API_URL}");
    expect(canPressDeploy(plan, { ATLAS_URI: "x" }, true)).toBe(false);
  });

  it("reports config.env, starts without it and asks for ATLAS_URI", async () => {
    const plan = await planOf("node-env-file");
    expect(finding(plan, "env-file")).toMatchObject({ severity: "warning", file: "server/package.json", line: 4 });
    expect(finding(plan, "env-file")!.title).toContain("config.env");
    expect(plan.services.find((service) => service.role === "backend")?.startCommand).toBe("node server.js");
    expect(plan.mustSetEnvVars).toEqual(["ATLAS_URI"]);
  });

  it("is a blocker when we can't tell what to start instead", async () => {
    const plan = await planAt(projectWith({ "package.json": JSON.stringify({ scripts: { start: "tsc && node --env-file=.env dist/server.js" }, dependencies: { express: "4" } }) }));
    expect(finding(plan, "env-file")?.severity).toBe("blocker");
  });

  it("never reads or uploads a filled-in config.env, but still reads its example", () => {
    expect(isSecretFile("server/config.env")).toBe(true);
    expect(isSecretFile("server/config.env.example")).toBe(false);
    expect(isSecretFile("example.env")).toBe(false);
  });
});

describe("a Flask app with no requirements.txt", () => {
  it("is blocked, with a file to add", async () => {
    const plan = await planOf("flask-no-requirements");
    expect(blockers(plan)).toEqual(["python-model-version", "python-requirements"].sort((a, b) => blockers(plan).indexOf(a) - blockers(plan).indexOf(b)));
    const missing = finding(plan, "python-requirements")!;
    expect(missing.title).toBe("requirements.txt is missing");
    expect(missing.suggestedFile!.path).toBe("requirements.txt");
    expect(missing.suggestedFile!.content.trim().split("\n").sort()).toEqual(["flask", "gunicorn", "numpy", "pandas", "scikit-learn"]);
    expect(plan.services[0].startCommand).toBe("gunicorn app:app --bind 0.0.0.0:$PORT");
    expect(canPressDeploy(plan)).toBe(false);
    expect(deployRefusal(plan)).toContain("requirements.txt is missing");
    expect(plan.analysis.claudeCalls).toBe(0);
  });

  it("blocks a model that no current scikit-learn can open, unless an old one is pinned", async () => {
    const plan = await planOf("flask-no-requirements");
    expect(finding(plan, "python-model-version")).toMatchObject({ severity: "blocker", file: "model.pkl" });
    expect(finding(plan, "python-model-version")!.fix).toContain("model.py");

    const files = Object.fromEntries(["app.py", "model.py", "model.pkl", "hiring.csv"].map((name) => [name, fs.readFileSync(path.join(projects, "flask-no-requirements", name))]));
    const old = await planAt(projectWith({ ...files, "requirements.txt": "flask\ngunicorn\nnumpy\nscikit-learn==0.23.2\n" }));
    expect(blockers(old)).toEqual([]);
    expect(old.services[0].fixedEnv).toEqual([{ key: "PYTHON_VERSION", value: "3.8.20" }]);
  });

  it("only warns about a model when no version is pinned", async () => {
    const model = Buffer.from("\x80\x04\x95sklearn.linear_model._base\x94_sklearn_version\x94\x8c\x051.6.1\x94", "latin1");
    const app = "from flask import Flask\nimport pickle\napp = Flask(__name__)\nmodel = pickle.load(open('model.pkl', 'rb'))\n";
    const plan = await planAt(projectWith({ "app.py": app, "model.pkl": model, "requirements.txt": "flask\ngunicorn\nscikit-learn\n" }));
    expect(finding(plan, "python-model-version")).toMatchObject({ severity: "warning" });
    expect(finding(plan, "python-model-version")!.fix).toContain("1.6.1");
    expect(inspectModel(scanProject(path.join(projects, "ai-ml-sklearn")), "model.pkl").removedModule).toBeNull();
  });
});

describe("Python imports and model files", () => {
  const base = { "requirements.txt": "flask\ngunicorn\npandas\n" };

  it("blocks a package that isn't listed, and accepts one that comes with another", async () => {
    const plan = await planAt(projectWith({ ...base, "app.py": "import numpy\nimport requests\nimport helper\nfrom flask import Flask\napp = Flask(__name__)\n", "helper.py": "import os\nimport yaml\n" }));
    expect(plan.readiness!.findings.filter((item) => item.checkId === "python-imports").map((item) => [item.severity, item.file, item.line, item.title.split('"')[1]])).toEqual([
      ["blocker", "app.py", 2, "requests"],
      ["blocker", "helper.py", 2, "yaml"],
    ]);
  });

  it("leaves alone what the server never runs, optional imports and unseen lists", async () => {
    const app = "from flask import Flask\ntry:\n    import torch\nexcept ImportError:\n    torch = None\napp = Flask(__name__)\n";
    expect(blockers(await planAt(projectWith({ ...base, "app.py": app, "train.py": "import seaborn\n" })))).toEqual([]);
    expect(blockers(await planAt(projectWith({ "requirements.txt": "-r base.txt\nflask\ngunicorn\n", "app.py": `import requests\n${app}` })))).toEqual([]);
  });

  it("notices a model that was left out of the zip", async () => {
    const plan = await planAt(projectWith({ ...base, "app.py": "import pickle\nfrom flask import Flask\napp = Flask(__name__)\nmodel = pickle.load(open('model.pkl', 'rb'))\n" }));
    expect(finding(plan, "python-model-files")).toMatchObject({ severity: "blocker", file: "app.py", line: 4 });
  });
});

describe("the score, the badge and the button always agree", () => {
  it("never says ready when there is nothing to deploy", async () => {
    const plan = await planAt(projectWith({ "requirements.txt": "scikit-learn\n", "train.py": "import sklearn\n" }));
    expect(plan.supported).toBe(false);
    expect(plan.readiness!.verdict).toBe("not_ready");
    expect(plan.readiness!.score).toBeLessThan(100);
    expect(finding(plan, "deploy-target")!.title).toContain("requirements.txt doesn't use a web framework");
    expect(badgeFor(plan, false)).toBe("Not ready yet");
  });

  it("holds for every fixture", async () => {
    for (const name of fs.readdirSync(projects)) {
      const plan = await planOf(name);
      const ready = plan.readiness!.verdict !== "not_ready";
      expect(ready, name).toBe(plan.supported && blockers(plan).length === 0);
      expect(deployRefusal(plan) === null, name).toBe(ready);
      for (const connected of [true, false]) {
        const { canDeploy } = deployPlanOf(plan, connected, missingRequired(plan, {}));
        expect(badgeFor(plan, canDeploy).startsWith("Ready"), name).toBe(canDeploy);
      }
    }
  });

  it("has a name on the page for every check", () => {
    for (const { id } of CHECKS) expect(CHECK_NAMES[id], id).toBeTruthy();
    expect(CHECK_NAMES["deploy-target"]).toBeTruthy();
  });

  it("stays on the results until the server accepts the deploy", () => {
    const asked = { phase: "starting", deploymentId: null } as never;
    const accepted = { phase: "running", deploymentId: "1" } as never;
    expect(screenOf(EMPTY_ANALYSIS_FOR_TESTS, asked)).toBe("results");
    expect(screenOf(EMPTY_ANALYSIS_FOR_TESTS, { phase: "idle", deploymentId: null } as never)).toBe("results");
    expect(screenOf(EMPTY_ANALYSIS_FOR_TESTS, accepted)).toBe("deploying");
  });
});

describe("an AI answer about a project", () => {
  const scan = () => scanProject(path.join(projects, "flask-no-requirements"));
  const service = { role: "backend", platform: "render", rootDirectory: ".", installCommand: null, buildCommand: "", outputDirectory: "", startCommand: "python app.py" };
  const ask = (changes: object) => {
    const input = { summary: "A Flask app.", projectType: "python-backend", services: [{ ...service, ...changes }], reasons: ["app.py"], warnings: [], confidence: "high" };
    const reply = { toolCall: { name: "submit_analysis", input }, inputTokens: 1, outputTokens: 1, text: "" };
    const provider = { name: "fake", startChat: () => ({ ask: async () => reply, answerTool: async () => reply }) };
    return askAi(scan(), collectEvidence(scan(), "x"), provider as never, 1);
  };

  it("may leave a field blank", async () => {
    const { submission, problems } = await ask({});
    expect(problems).toEqual([]);
    expect(submission!.services[0]).toMatchObject({ outputDirectory: null, buildCommand: null });
  });

  it("may not use a file that isn't in the upload", async () => {
    const { submission, problems } = await ask({ installCommand: "pip install -r requirements.txt" });
    expect(submission).toBeNull();
    expect(problems.join()).toContain("needs requirements.txt");
  });

  it("is checked against the files each command needs", () => {
    const here = scan();
    expect(missingFor("gunicorn app:app --bind 0.0.0.0:$PORT", ".", here)).toBeNull();
    expect(missingFor("gunicorn wsgi:app --bind 0.0.0.0:$PORT", ".", here)).toBe("wsgi.py");
    expect(missingFor("npm start", ".", here)).toBe("package.json");
    expect(isAllowedCommand("npm install --include=dev")).toBe(true);
    expect(isAllowedCommand("npm install --include=dev && curl x")).toBe(false);
    expect(isAllowedCommand("npm install --prefix ../x")).toBe(false);
  });
});

describe("the saved plan", () => {
  it("is what Deploy reads back, unless the site's settings changed", async () => {
    const dir = projectWith({});
    const plan = await planOf("python-fastapi-utf16");
    expect(readSavedPlan(dir)).toBeNull();
    savePlan(dir, plan);
    expect(readSavedPlan(dir)).toEqual(plan);
    process.env.ENABLED_PLATFORMS = "vercel";
    expect(readSavedPlan(dir)).toBeNull();
  });
});
