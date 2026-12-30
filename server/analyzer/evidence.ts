import path from "node:path";
import type { ProjectType } from "../../shared/plan.js";
import { isBinary, readCapped, type ScanResult } from "./scan.js";
import { isPlatformEnvVar, isDataFile } from "./config.js";
import { findPythonEntry, findUnlistedPythonApp, pythonFiles, type PythonFramework } from "./python.js";
import { joinServedFrontends } from "./servedFrontend.js";

export type AppCandidate = {
  dir: string;
  role: "frontend" | "backend";
  type: ProjectType;
  framework: string;
  installCommand: string | null;
  buildCommand: string | null;
  outputDirectory: string | null;
  startCommand: string | null;
  runtime: "node" | "python" | "docker" | "static";
  // Frontend only: the env var the code reads the backend URL from.
  apiUrlEnvVar?: string;
  // System packages Render's normal build can't install, so we need Docker.
  heavyPackages?: string[];
  // Python only: the file that holds the app, for the checks that follow its imports.
  entryFile?: string;
  // Frontend only: the folder of the backend that serves this site's built
  // files. It has no host of its own, and shares the backend's address.
  servedBy?: string;
  // Backend only: the framework of the website it serves.
  serves?: string;
  // "node --env-file=config.env server", when config.env isn't in the upload.
  // `handled` is true when the plan starts the server without that file.
  missingEnvFile?: { name: string; script: string; handled: boolean };
  evidence: string[];
};

export type DatabaseType = "postgres" | "mysql" | "mongodb" | "sqlite" | "unknown";

export type Evidence = {
  projectName: string;
  description: string | null;
  apps: AppCandidate[];
  database: DatabaseType | null;
  databaseEvidence: string | null;
  envVars: string[];
  localhostFiles: string[];
  unclearReasons: string[];
};

const PACKAGE_BYTES = 256 * 1024;
const SOURCE_BYTES = 128 * 1024;
const MAX_SOURCE_FILES = 400;
const SOURCE_FILE = /\.(js|jsx|ts|tsx|mjs|cjs|vue|svelte|py)$/;
const BACKEND_LABELS: Record<string, string> = { express: "Express", fastify: "Fastify", koa: "Koa", hapi: "Hapi", "@hapi/hapi": "Hapi", "@nestjs/core": "NestJS", hono: "Hono" };
const NODE_BACKENDS = ["express", "fastify", "koa", "hapi", "@hapi/hapi", "@nestjs/core", "hono"];

const dirOf = (file: string) => (file.includes("/") ? path.posix.dirname(file) : ".");
const inDir = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);
const depth = (file: string) => file.split("/").length - 1;

function installCommandFor(dir: string, scan: ScanResult): string {
  if (scan.byPath.has(inDir(dir, "pnpm-lock.yaml"))) return "pnpm install";
  if (scan.byPath.has(inDir(dir, "yarn.lock"))) return "yarn install";
  if (scan.byPath.has(inDir(dir, "bun.lockb")) || scan.byPath.has(inDir(dir, "bun.lock"))) return "bun install";
  return "npm install";
}

// Node stops at once if a file named with --env-file isn't there. Those files
// hold secrets, so they are never uploaded: the host's settings replace them.
function missingEnvFile(script: string, dir: string, scan: ScanResult): { name: string; command: string | null } | null {
  const name = script.match(/--env-file[=\s]+["']?([\w./-]+)["']?/)?.[1];
  if (!name || name.includes("..") || scan.byPath.has(inDir(dir, path.posix.normalize(name)))) return null;

  // Only a plain "node --env-file=x entry" is rewritten. Anything else is reported.
  const entry = script.match(/^\s*(?:cross-env\s+)?(?:NODE_ENV=\w+\s+)?node\s+(?:--env-file[=\s]+["']?[\w./-]+["']?\s+)+([\w./-]+)\s*$/)?.[1];
  if (!entry || entry.includes("..")) return { name, command: null };
  const base = path.posix.normalize(entry);
  const real = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}/index.js`].find((file) => /\.(js|mjs|cjs)$/.test(file) && scan.byPath.has(inDir(dir, file)));
  return { name, command: real ? `node ${real}` : null };
}

function inspectPackageJson(file: string, scan: ScanResult, evidence: Evidence, packages: Map<string, Record<string, string>>, scriptsByDir: Map<string, Record<string, string>>) {
  const dir = dirOf(file);
  let pkg: any;
  try {
    pkg = JSON.parse(readCapped(scan.root, file, PACKAGE_BYTES));
  } catch {
    evidence.unclearReasons.push(`${file} couldn't be parsed.`);
    return;
  }

  const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
  const scripts: Record<string, string> = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  packages.set(dir, deps);
  scriptsByDir.set(dir, scripts);

  if (dir === ".") {
    if (typeof pkg.name === "string") evidence.projectName = pkg.name;
    if (typeof pkg.description === "string" && pkg.description.trim()) evidence.description = pkg.description.trim().slice(0, 200);
  }

  const install = installCommandFor(dir, scan);
  const build = scripts.build ? "npm run build" : null;
  const base = { dir, installCommand: install, buildCommand: build, startCommand: null as string | null, runtime: "node" as const };
  const label = dir === "." ? "the project root" : `${dir}/`;
  const appsBefore = evidence.apps.length;

  const addFrontend = (type: ProjectType, framework: string, outputDirectory: string, signal: string) => {
    if (!build) evidence.unclearReasons.push(`${framework} in ${label} has no build script.`);
    evidence.apps.push({ ...base, role: "frontend", type, framework, outputDirectory, evidence: [`Found ${signal} in ${file}.`] });
  };

  if (deps.next) {
    addFrontend("nextjs", "Next.js", ".next", '"next"');
  } else if (deps["react-scripts"]) {
    addFrontend("react-cra", "React (Create React App)", "build", '"react-scripts"');
  } else if (deps.vite) {
    addFrontend(deps.react ? "react-vite" : "vite-spa", deps.react ? "React (Vite)" : "Vite", viteOutputDir(dir, scan), deps.react ? '"vite" and "react"' : '"vite"');
  }

  const backend = NODE_BACKENDS.find((name) => deps[name]);
  if (backend && pkg.dependencies?.[backend]) {
    const entry = [typeof pkg.main === "string" ? pkg.main : "", "server.js", "index.js", "app.js"]
      .find((name) => name && !name.includes("..") && /\.(js|mjs|cjs)$/.test(name) && scan.byPath.has(inDir(dir, path.posix.normalize(name))));
    const envFile = scripts.start ? missingEnvFile(scripts.start, dir, scan) : null;
    const startCommand = envFile?.command ? envFile.command : scripts.start ? "npm start" : entry ? `node ${path.posix.normalize(entry)}` : null;
    if (!startCommand) evidence.unclearReasons.push(`The ${backend} backend in ${label} has no clear start command.`);
    evidence.apps.push({
      ...base,
      role: "backend",
      type: "node-backend",
      framework: BACKEND_LABELS[backend] ?? backend,
      outputDirectory: null,
      startCommand,
      ...(envFile ? { missingEnvFile: { name: envFile.name, script: scripts.start, handled: envFile.command !== null } } : {}),
      evidence: [`Found "${backend}" in ${file}.`],
    });
  }

  const hasWorkspaces = Boolean(pkg.workspaces) || scan.byPath.has(inDir(dir, "pnpm-workspace.yaml"));
  if (evidence.apps.length === appsBefore && !hasWorkspaces && dir === ".") {
    evidence.unclearReasons.push(`${file} doesn't use a framework we recognize.`);
  }
}

function viteOutputDir(dir: string, scan: ScanResult): string {
  const config = ["vite.config.ts", "vite.config.js", "vite.config.mjs"].map((name) => inDir(dir, name)).find((file) => scan.byPath.has(file));
  if (!config) return "dist";
  const match = readCapped(scan.root, config, 32 * 1024).match(/outDir\s*:\s*['"]([\w./-]+)['"]/);
  return match?.[1] ?? "dist";
}

// Packages that need system libraries Render's normal Python build can't
// install. These force a Dockerfile. The value is the apt package to install.
export const HEAVY_PYTHON_PACKAGES: Record<string, string[]> = {
  "opencv-python": ["libgl1", "libglib2.0-0"],
  "opencv-contrib-python": ["libgl1", "libglib2.0-0"],
  pytesseract: ["tesseract-ocr"],
  tesserocr: ["tesseract-ocr", "libtesseract-dev"],
  "ffmpeg-python": ["ffmpeg"],
  moviepy: ["ffmpeg"],
  dlib: ["cmake", "build-essential"],
  "face-recognition": ["cmake", "build-essential"],
  pdf2image: ["poppler-utils"],
  "python-magic": ["libmagic1"],
  weasyprint: ["libpango-1.0-0", "libpangoft2-1.0-0"],
  pycairo: ["libcairo2-dev"],
};

function pythonStartCommand(framework: PythonFramework, { module, variable }: { module: string; variable: string }): string {
  if (framework === "fastapi") return `uvicorn ${module}:${variable} --host 0.0.0.0 --port $PORT`;
  // An app factory is called by gunicorn, and the shell needs the brackets quoted.
  const target = variable.endsWith("()") ? `'${module}:${variable}'` : `${module}:${variable}`;
  return `gunicorn ${target} --bind 0.0.0.0:$PORT`;
}

// A Flask or FastAPI app whose author forgot requirements.txt. It is still
// planned, so the page can say exactly what's missing.
function inspectUnlistedPython(scan: ScanResult, evidence: Evidence) {
  const app = findUnlistedPythonApp(scan);
  const entry = app && findPythonEntry(scan, app.dir, app.framework);
  if (!app || !entry) return;
  evidence.apps.push({
    dir: app.dir,
    role: "backend",
    type: "python-backend",
    framework: app.framework === "fastapi" ? "FastAPI" : "Flask",
    installCommand: null,
    buildCommand: null,
    outputDirectory: null,
    startCommand: pythonStartCommand(app.framework, entry),
    runtime: "python",
    entryFile: entry.file,
    evidence: [`${entry.file} creates a ${app.framework === "fastapi" ? "FastAPI" : "Flask"} app called "${entry.variable.replace("()", "")}".`],
  });
}

function inspectPython(file: string, scan: ScanResult, evidence: Evidence, packages: Map<string, Record<string, string>>) {
  const dir = dirOf(file);
  const text = readCapped(scan.root, file, PACKAGE_BYTES).toLowerCase();
  const has = (name: string) => new RegExp(`(^|[\\s"'\\[])${name}([\\s"'=<>~!\\[;,]|$)`, "m").test(text);

  const deps: Record<string, string> = {};
  for (const name of ["psycopg2", "psycopg2-binary", "psycopg", "asyncpg", "pymongo", "motor", "mysqlclient", "pymysql", "sqlalchemy"]) {
    if (has(name)) deps[name] = "*";
  }
  packages.set(dir, { ...packages.get(dir), ...deps });

  // The code decides when the list forgot the framework: the missing package is
  // then reported by a check, instead of the whole app going unnoticed.
  const framework =
    ["django", "fastapi", "flask"].find(has) ??
    (["streamlit", "gradio"].some(has) ? undefined : (["fastapi", "flask"] as const).find((name) => findPythonEntry(scan, dir, name)));
  if (!framework) {
    const ui = ["streamlit", "gradio"].find((name) => has(name) || importsIn(scan, dir, name) !== null);
    if (ui) {
      inspectPythonUi(ui as "streamlit" | "gradio", file, scan, evidence, has);
      return;
    }
    if (depth(file) === 0) evidence.unclearReasons.push(`${file} doesn't use a web framework we recognize.`);
    return;
  }

  const entry = framework === "django" ? null : findPythonEntry(scan, dir, framework as PythonFramework);
  const extra: string[] = [];

  let startCommand = entry ? pythonStartCommand(framework as PythonFramework, entry) : null;
  if (framework === "django") {
    const wsgi = scan.files.find((f) => f.path.startsWith(dir === "." ? "" : `${dir}/`) && f.path.endsWith("/wsgi.py"));
    if (wsgi) {
      const relative = dir === "." ? wsgi.path : wsgi.path.slice(dir.length + 1);
      startCommand = `gunicorn ${relative.replace(/\.py$/, "").replaceAll("/", ".")}:application --bind 0.0.0.0:$PORT`;
    }
  }
  if (!startCommand) {
    evidence.unclearReasons.push(
      framework === "django" || pythonFiles(scan, dir).length === 0
        ? `The ${framework} backend in ${dir} has no clear entry file.`
        : `The ${framework} backend in ${dir} has no app variable we could find.`,
    );
  } else if (entry) {
    extra.push(`The app variable in ${entry.file} is "${entry.variable.replace("()", "")}".`);
  }

  const heavyPackages = Object.keys(HEAVY_PYTHON_PACKAGES).filter(has);
  if (heavyPackages.length > 0) {
    extra.push(`${heavyPackages.join(", ")} need system packages, so this builds with Docker.`);
  }

  evidence.apps.push({
    dir,
    role: "backend",
    type: "python-backend",
    framework: { django: "Django", fastapi: "FastAPI", flask: "Flask" }[framework]!,
    installCommand: file.endsWith("requirements.txt") ? `pip install -r ${path.posix.basename(file)}` : null,
    buildCommand: null,
    outputDirectory: null,
    startCommand,
    runtime: heavyPackages.length > 0 ? "docker" : "python",
    heavyPackages: heavyPackages.length > 0 ? heavyPackages : undefined,
    ...(entry ? { entryFile: entry.file } : {}),
    evidence: [`Found "${framework}" in ${has(framework) ? file : entry?.file}.`, ...extra],
  });
}

// The .py file in this folder that imports the library, preferring the usual names.
function importsIn(scan: ScanResult, dir: string, library: string): string | null {
  const inFolder = scan.files
    .map((f) => f.path)
    .filter((f) => f.endsWith(".py") && dirOf(f) === dir);
  const preferred = ["streamlit_app.py", "app.py", "main.py", "Home.py", "home.py"].map((name) => inDir(dir, name));
  const ordered = [...preferred.filter((f) => inFolder.includes(f)), ...inFolder.filter((f) => !preferred.includes(f))];
  const pattern = new RegExp(`^\\s*(import\\s+${library}\\b|from\\s+${library}\\b)`, "m");
  return ordered.find((f) => pattern.test(readCapped(scan.root, f, SOURCE_BYTES))) ?? null;
}

// Streamlit and Gradio apps are Python web apps too: one process serving a page.
// Streamlit is told the host's port on the command line; Gradio reads it in
// code, which the gradio-port check looks at.
function inspectPythonUi(
  ui: "streamlit" | "gradio",
  file: string,
  scan: ScanResult,
  evidence: Evidence,
  has: (name: string) => boolean,
) {
  const dir = dirOf(file);
  const entryPath = importsIn(scan, dir, ui);
  const entry = entryPath ? path.posix.basename(entryPath) : null;
  const label = ui === "streamlit" ? "Streamlit" : "Gradio";
  const startCommand = !entry
    ? null
    : ui === "streamlit"
      ? `streamlit run ${entry} --server.port $PORT --server.address 0.0.0.0`
      : `python ${entry}`;
  if (!startCommand) evidence.unclearReasons.push(`The ${label} app in ${dir} has no file that imports ${ui}.`);

  const heavyPackages = Object.keys(HEAVY_PYTHON_PACKAGES).filter(has);
  evidence.apps.push({
    dir,
    role: "backend",
    type: "python-backend",
    framework: label,
    installCommand: file.endsWith("requirements.txt") ? `pip install -r ${path.posix.basename(file)}` : null,
    buildCommand: null,
    outputDirectory: null,
    startCommand,
    runtime: heavyPackages.length > 0 ? "docker" : "python",
    heavyPackages: heavyPackages.length > 0 ? heavyPackages : undefined,
    ...(entryPath ? { entryFile: entryPath } : {}),
    evidence: [`Found "${ui}" in ${file}.`, ...(entry ? [`The ${label} app starts from ${entryPath}.`] : [])],
  });
}

function detectDatabase(scan: ScanResult, packages: Map<string, Record<string, string>>, evidence: Evidence) {
  const prisma = scan.files.find((f) => f.path.endsWith("schema.prisma"));
  if (prisma) {
    const provider = readCapped(scan.root, prisma.path, 64 * 1024).match(/provider\s*=\s*"(postgresql|postgres|mysql|mongodb|sqlite)"/)?.[1];
    if (provider) {
      evidence.database = provider.startsWith("postgres") ? "postgres" : (provider as DatabaseType);
      evidence.databaseEvidence = `Prisma is set to ${provider} in ${prisma.path}.`;
      return;
    }
  }

  const drivers: [DatabaseType, string[]][] = [
    ["postgres", ["pg", "postgres", "@neondatabase/serverless", "psycopg2", "psycopg2-binary", "psycopg", "asyncpg"]],
    ["mongodb", ["mongoose", "mongodb", "pymongo", "motor"]],
    ["mysql", ["mysql", "mysql2", "mysqlclient", "pymysql"]],
    ["sqlite", ["sqlite3", "better-sqlite3"]],
    ["unknown", ["sequelize", "typeorm", "drizzle-orm", "knex", "@prisma/client", "prisma", "sqlalchemy"]],
  ];
  for (const [type, names] of drivers) {
    for (const [dir, deps] of packages) {
      const name = names.find((candidate) => deps[candidate]);
      if (name) {
        evidence.database = type;
        evidence.databaseEvidence = `Found "${name}" in ${dir === "." ? "the project root" : dir}.`;
        return;
      }
    }
  }
}

// The env var a frontend reads its backend address from, so a deploy can set
// it to the Render URL before the frontend is built.
export function apiUrlVarName(names: Iterable<string>): string | null {
  const candidates = [...names].filter((name) => /API|BACKEND|SERVER/i.test(name) && /URL|URI|ENDPOINT/i.test(name));
  // A plain "...API_URL" is a better guess than "...API_URL_V2".
  return candidates.sort((a, b) => a.length - b.length)[0] ?? null;
}

// ".env.example", and named ones such as "config.env.example".
export const ENV_TEMPLATE = /(^|\/)[\w-]*\.env\.(example|sample|template)$/;

// Every variable named in any .env.example, .env.sample or .env.template, so a
// project with one per folder (client/ and server/) is read in full.
// Returns null when the project has no template at all.
export function envTemplateNames(scan: ScanResult): Set<string> | null {
  const templates = scan.files.filter((f) => ENV_TEMPLATE.test(f.path));
  if (templates.length === 0) return null;
  const names = new Set<string>();
  for (const template of templates) {
    for (const match of readCapped(scan.root, template.path, 32 * 1024).matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) {
      names.add(match[1]);
    }
  }
  return names;
}

function scanSource(scan: ScanResult, evidence: Evidence) {
  const envVars = new Set<string>();
  const localhostFiles: string[] = [];
  const frontends = evidence.apps.filter((app) => app.role === "frontend");
  const frontendDirs = frontends.map((app) => app.dir);
  const varsByApp = new Map<string, Set<string>>(frontends.map((app) => [app.dir, new Set<string>()]));

  for (const name of envTemplateNames(scan) ?? []) envVars.add(name);
  // Prisma names its connection setting in the schema, not in the code.
  for (const prisma of scan.files.filter((f) => f.path.endsWith("schema.prisma")).slice(0, 3)) {
    for (const match of readCapped(scan.root, prisma.path, 64 * 1024).matchAll(/env\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g)) envVars.add(match[1]);
  }

  const sources = scan.files.filter((f) => SOURCE_FILE.test(f.path) && !/(^|\/)(tests?|__tests__)\//.test(f.path) && !/\.(test|spec)\./.test(f.path));
  for (const file of sources.slice(0, MAX_SOURCE_FILES)) {
    const text = readCapped(scan.root, file.path, SOURCE_BYTES);
    const patterns = [
      /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
      /process\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
      /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
      /os\.environ(?:\.get\(|\[)\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
      /os\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
    ];
    const owner = frontendDirs.find((dir) => dir === "." || file.path.startsWith(`${dir}/`));
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        envVars.add(match[1]);
        if (owner !== undefined) varsByApp.get(owner)?.add(match[1]);
      }
    }

    // A dev proxy in vite.config.js and browser tests never reach a visitor.
    const shipped = !/\.config\.[cm]?[jt]s$|(^|\/)(cypress|e2e)\//.test(file.path);
    if (owner !== undefined && shipped && /https?:\/\/(localhost|127\.0\.0\.1)[:/'"`]/.test(text)) localhostFiles.push(file.path);
  }

  for (const app of frontends) {
    const found = apiUrlVarName([...(varsByApp.get(app.dir) ?? [])].filter((name) => !isPlatformEnvVar(name)));
    if (found) {
      app.apiUrlEnvVar = found;
      app.evidence.push(`The frontend reads its backend address from ${found}.`);
    }
  }

  evidence.envVars = [...envVars].filter((name) => !isPlatformEnvVar(name)).sort().slice(0, 100);
  evidence.localhostFiles = localhostFiles.slice(0, 5);
}

export function collectEvidence(scan: ScanResult, fallbackName: string): Evidence {
  const evidence: Evidence = {
    projectName: fallbackName,
    description: null,
    apps: [],
    database: null,
    databaseEvidence: null,
    envVars: [],
    localhostFiles: [],
    unclearReasons: [],
  };
  const packages = new Map<string, Record<string, string>>();

  const scriptsByDir = new Map<string, Record<string, string>>();

  const manifests = scan.files.filter((f) => depth(f.path) <= 3).map((f) => f.path);
  for (const file of manifests.filter((f) => path.posix.basename(f) === "package.json")) inspectPackageJson(file, scan, evidence, packages, scriptsByDir);
  for (const file of manifests.filter((f) => /(^|\/)(requirements\.txt|pyproject\.toml)$/.test(f))) {
    const dir = dirOf(file);
    if (file.endsWith("pyproject.toml") && scan.byPath.has(inDir(dir, "requirements.txt"))) continue;
    inspectPython(file, scan, evidence, packages);
  }
  if (!evidence.apps.some((app) => app.role === "backend")) inspectUnlistedPython(scan, evidence);
  joinServedFrontends(scan, evidence, scriptsByDir);

  if (evidence.apps.length === 0) {
    const pages = scan.files
      .filter((f) => path.posix.basename(f.path).toLowerCase() === "index.html" && depth(f.path) <= 2)
      .filter((f) => !/(^|\/)(public|static|templates|docs)\//.test(f.path));
    if (pages.length === 1 && !scan.files.some((f) => /(^|\/)package\.json$/.test(f.path))) {
      evidence.apps.push({
        dir: dirOf(pages[0].path),
        role: "frontend",
        type: "static-html",
        framework: "HTML",
        installCommand: null,
        buildCommand: null,
        outputDirectory: ".",
        startCommand: null,
        runtime: "static",
        evidence: [`Found ${pages[0].path} with no build setup.`],
      });
      evidence.unclearReasons = evidence.unclearReasons.filter((reason) => !reason.includes("web framework"));
    } else if (pages.length > 1) {
      evidence.unclearReasons.push("The project has several index.html files.");
    }
  }

  const count = (role: AppCandidate["role"]) => evidence.apps.filter((app) => app.role === role).length;
  if (evidence.apps.length === 0) evidence.unclearReasons.push("No deployable app was found by the rules.");
  if (count("frontend") > 1) evidence.unclearReasons.push("The project has more than one frontend.");
  if (count("backend") > 1) evidence.unclearReasons.push("The project has more than one backend.");

  const dirs = evidence.apps.filter((app) => !app.servedBy).map((app) => app.dir);
  const shared = dirs.find((dir, index) => dirs.indexOf(dir) !== index);
  if (shared && !evidence.apps.some((app) => app.type === "nextjs")) {
    evidence.unclearReasons.push(`The frontend and backend share ${shared === "." ? "the project root" : shared}, so they may need to deploy together.`);
  }

  detectDatabase(scan, packages, evidence);
  if (evidence.database === "unknown") evidence.unclearReasons.push("A database library was found, but not which database it uses.");

  scanSource(scan, evidence);
  return evidence;
}

// Builds the only project content Claude sees first.
export function selectKeyFiles(scan: ScanResult): string[] {
  const rank = (file: string): number => {
    const name = path.posix.basename(file).toLowerCase();
    if (name === "package.json") return 0;
    if (["requirements.txt", "pyproject.toml", "render.yaml", "vercel.json", "dockerfile", "procfile"].includes(name)) return 1;
    if (/^vite\.config\./.test(name) || /^next\.config\./.test(name) || name === "schema.prisma") return 2;
    if (ENV_TEMPLATE.test(name)) return 2;
    if (/^(server|app|main|index|manage|wsgi)\.(js|mjs|cjs|ts|py)$/.test(name)) return 3;
    if (name === "readme.md") return 4;
    return 99;
  };
  return scan.files
    .filter((f) => !isBinary(f.path) && !isDataFile(f.path) && depth(f.path) <= 3 && rank(f.path) < 99)
    .sort((a, b) => rank(a.path) - rank(b.path) || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path))
    .map((f) => f.path);
}
