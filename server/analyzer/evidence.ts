import path from "node:path";
import type { ProjectType } from "../../shared/plan.js";
import { isBinary, readCapped, type ScanResult } from "./scan.js";

export type AppCandidate = {
  dir: string;
  role: "frontend" | "backend";
  type: ProjectType;
  framework: string;
  installCommand: string | null;
  buildCommand: string | null;
  outputDirectory: string | null;
  startCommand: string | null;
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
const IGNORED_ENV_VARS = new Set(["NODE_ENV", "PORT", "PATH", "HOME", "PWD", "CI", "DEV", "PROD", "MODE", "SSR", "BASE_URL"]);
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

function inspectPackageJson(file: string, scan: ScanResult, evidence: Evidence, packages: Map<string, Record<string, string>>) {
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

  if (dir === ".") {
    if (typeof pkg.name === "string") evidence.projectName = pkg.name;
    if (typeof pkg.description === "string" && pkg.description.trim()) evidence.description = pkg.description.trim().slice(0, 200);
  }

  const install = installCommandFor(dir, scan);
  const build = scripts.build ? "npm run build" : null;
  const base = { dir, installCommand: install, buildCommand: build, startCommand: null as string | null };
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
    const startCommand = scripts.start ? "npm start" : entry ? `node ${path.posix.normalize(entry)}` : null;
    if (!startCommand) evidence.unclearReasons.push(`The ${backend} backend in ${label} has no clear start command.`);
    evidence.apps.push({
      ...base,
      role: "backend",
      type: "node-backend",
      framework: BACKEND_LABELS[backend] ?? backend,
      outputDirectory: null,
      startCommand,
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

function inspectPython(file: string, scan: ScanResult, evidence: Evidence, packages: Map<string, Record<string, string>>) {
  const dir = dirOf(file);
  const text = readCapped(scan.root, file, PACKAGE_BYTES).toLowerCase();
  const has = (name: string) => new RegExp(`(^|[\\s"'\\[])${name}([\\s"'=<>~!\\[;,]|$)`, "m").test(text);

  const deps: Record<string, string> = {};
  for (const name of ["psycopg2", "psycopg2-binary", "psycopg", "asyncpg", "pymongo", "motor", "mysqlclient", "pymysql", "sqlalchemy"]) {
    if (has(name)) deps[name] = "*";
  }
  packages.set(dir, { ...packages.get(dir), ...deps });

  const framework = ["django", "fastapi", "flask"].find(has);
  if (!framework) {
    if (depth(file) === 0) evidence.unclearReasons.push(`${file} doesn't use a web framework we recognize.`);
    return;
  }

  const entry = ["main.py", "app.py", "wsgi.py", "server.py"].find((name) => scan.byPath.has(inDir(dir, name)));
  const module = entry?.replace(".py", "");
  let startCommand: string | null = null;
  if (framework === "fastapi" && module) startCommand = `uvicorn ${module}:app --host 0.0.0.0 --port $PORT`;
  if (framework === "flask" && module) startCommand = `gunicorn ${module}:app --bind 0.0.0.0:$PORT`;
  if (framework === "django") {
    const wsgi = scan.files.find((f) => f.path.startsWith(dir === "." ? "" : `${dir}/`) && f.path.endsWith("/wsgi.py"));
    if (wsgi) {
      const relative = dir === "." ? wsgi.path : wsgi.path.slice(dir.length + 1);
      startCommand = `gunicorn ${relative.replace(/\.py$/, "").replaceAll("/", ".")}:application --bind 0.0.0.0:$PORT`;
    }
  }
  if (!startCommand) evidence.unclearReasons.push(`The ${framework} backend in ${dir} has no clear entry file.`);

  evidence.apps.push({
    dir,
    role: "backend",
    type: "python-backend",
    framework: { django: "Django", fastapi: "FastAPI", flask: "Flask" }[framework]!,
    installCommand: file.endsWith("requirements.txt") ? `pip install -r ${path.posix.basename(file)}` : null,
    buildCommand: null,
    outputDirectory: null,
    startCommand,
    evidence: [`Found "${framework}" in ${file}.`],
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

function scanSource(scan: ScanResult, evidence: Evidence) {
  const envVars = new Set<string>();
  const localhostFiles: string[] = [];
  const frontendDirs = evidence.apps.filter((app) => app.role === "frontend").map((app) => app.dir);

  const template = scan.files.find((f) => /(^|\/)\.env\.(example|sample|template)$/.test(f.path));
  if (template) {
    for (const match of readCapped(scan.root, template.path, 32 * 1024).matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) {
      envVars.add(match[1]);
    }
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
    for (const pattern of patterns) for (const match of text.matchAll(pattern)) envVars.add(match[1]);

    const inFrontend = frontendDirs.some((dir) => dir === "." || file.path.startsWith(`${dir}/`));
    if (inFrontend && /https?:\/\/(localhost|127\.0\.0\.1)[:/'"`]/.test(text)) localhostFiles.push(file.path);
  }

  evidence.envVars = [...envVars].filter((name) => !IGNORED_ENV_VARS.has(name)).sort().slice(0, 100);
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

  const manifests = scan.files.filter((f) => depth(f.path) <= 3).map((f) => f.path);
  for (const file of manifests.filter((f) => path.posix.basename(f) === "package.json")) inspectPackageJson(file, scan, evidence, packages);
  for (const file of manifests.filter((f) => /(^|\/)(requirements\.txt|pyproject\.toml)$/.test(f))) {
    const dir = dirOf(file);
    if (file.endsWith("pyproject.toml") && scan.byPath.has(inDir(dir, "requirements.txt"))) continue;
    inspectPython(file, scan, evidence, packages);
  }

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

  const dirs = evidence.apps.map((app) => app.dir);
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
    if (/^\.env\.(example|sample|template)$/.test(name)) return 2;
    if (/^(server|app|main|index|manage|wsgi)\.(js|mjs|cjs|ts|py)$/.test(name)) return 3;
    if (name === "readme.md") return 4;
    return 99;
  };
  return scan.files
    .filter((f) => !isBinary(f.path) && depth(f.path) <= 3 && rank(f.path) < 99)
    .sort((a, b) => rank(a.path) - rank(b.path) || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path))
    .map((f) => f.path);
}
