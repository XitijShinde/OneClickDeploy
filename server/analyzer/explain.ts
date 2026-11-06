import path from "node:path";
import type { Explanation, Service } from "../../shared/plan.js";
import { LIMITS } from "./config.js";
import type { Evidence } from "./evidence.js";
import { selectKeyFiles } from "./evidence.js";
import { DATABASE_NAMES, PLATFORM_NAMES } from "./rules.js";
import type { ScanResult } from "./scan.js";

// Explains a project from the rules alone, so every upload gets a detailed
// plan for 0 tokens. What the rules can't name is returned in
// filesToExplain / foldersToExplain, which is all the AI is asked about.

export type RulesExplanation = {
  explanation: Explanation;
  filesToExplain: string[];
  foldersToExplain: string[];
};

const inDir = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);
const depth = (file: string) => file.split("/").length - 1;
const label = (dir: string) => (dir === "." ? "the project root" : `${dir}/`);
const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");
const EXPLAINABLE = /\.(js|jsx|ts|tsx|mjs|cjs|vue|svelte|py|css|html|json|md|ya?ml|toml)$/;

const FILE_NOTES: [RegExp, string][] = [
  [/^package\.json$/, "Lists the dependencies and the npm scripts."],
  [/^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/, "Locks the exact dependency versions."],
  [/^vite\.config\.(js|ts|mjs|cjs)$/, "Vite build settings, including the output folder."],
  [/^next\.config\.(js|ts|mjs|cjs)$/, "Next.js build and routing settings."],
  [/^tsconfig(\..+)?\.json$/, "TypeScript compiler settings."],
  [/^tailwind\.config\.(js|ts|cjs|mjs)$/, "Tailwind CSS settings."],
  [/^postcss\.config\.(js|cjs|mjs)$/, "PostCSS plugins the build runs."],
  [/^(eslint\.config\.(js|mjs|cjs)|\.eslintrc(\..+)?)$/, "Code style rules."],
  [/^index\.html$/, "The page the browser loads first."],
  [/^main\.(jsx|tsx|js|ts)$/, "Entry file that starts the frontend."],
  [/^App\.(jsx|tsx|js|ts)$/, "Top-level component that holds the pages."],
  [/^(server|app|index)\.(js|mjs|cjs|ts)$/, "Server entry file that listens for requests."],
  [/^requirements\.txt$/, "Python packages installed with pip."],
  [/^pyproject\.toml$/, "Python project and dependency settings."],
  [/^(app|main|server)\.py$/, "Python web app entry file."],
  [/^wsgi\.py$/, "Entry point a production Python server loads."],
  [/^asgi\.py$/, "Async entry point a production Python server loads."],
  [/^manage\.py$/, "Django command-line tool."],
  [/^settings\.py$/, "Django settings, including the database connection."],
  [/^urls\.py$/, "Django URL routes."],
  [/^models\.py$/, "Database tables as Python classes."],
  [/^schema\.prisma$/, "The database tables Prisma manages."],
  [/^\.env\.(example|sample|template)$/, "The environment variable names, without their values."],
  [/^readme\.md$/i, "Notes written by the project author."],
  [/^dockerfile$/i, "Container build steps."],
  [/^procfile$/i, "The process command some hosts read."],
  [/^render\.yaml$/, "Render service settings."],
  [/^vercel\.json$/, "Vercel build and routing settings."],
  [/^\.gitignore$/, "Files git is told not to track."],
  [/\.(test|spec)\.(js|jsx|ts|tsx|py)$/, "Automated test."],
  [/^(style|styles|index|app|main)\.css$/, "Styles for the app."],
];

const FOLDER_NOTES: Record<string, string> = {
  src: "The application source code.",
  public: "Files served exactly as they are, such as images.",
  static: "Files served exactly as they are.",
  assets: "Images, fonts, and other media.",
  components: "Reusable pieces of the interface.",
  pages: "One file per page or route.",
  views: "One file per screen.",
  routes: "The HTTP routes the server answers.",
  api: "The API endpoints.",
  controllers: "The code that handles each request.",
  models: "The database models.",
  migrations: "Scripts that change the database structure.",
  templates: "HTML the server fills in and returns.",
  styles: "Stylesheets.",
  css: "Stylesheets.",
  hooks: "Reusable React hooks.",
  utils: "Small helper functions.",
  helpers: "Small helper functions.",
  lib: "Shared code used across the project.",
  config: "Configuration files.",
  scripts: "Scripts developers run by hand.",
  tests: "Automated tests.",
  test: "Automated tests.",
  docs: "Documentation.",
  data: "Data files the app reads.",
  db: "Database setup and queries.",
  database: "Database setup and queries.",
  server: "The backend code.",
  backend: "The backend code.",
  client: "The frontend code.",
  frontend: "The frontend code.",
  middleware: "Code that runs on every request.",
  services: "Code that talks to other systems.",
  store: "Front-end state shared between components.",
  context: "React context shared between components.",
  images: "Images used by the app.",
  fonts: "Fonts used by the app.",
};

function fileNote(file: string): string | null {
  const name = path.posix.basename(file);
  return FILE_NOTES.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

// Manifests and configs that prove what an app in this folder is.
function appFiles(dir: string, scan: ScanResult): string[] {
  const names = [
    "package.json", "requirements.txt", "pyproject.toml",
    "vite.config.ts", "vite.config.js", "next.config.js", "next.config.ts", "index.html",
  ];
  return names.map((name) => inDir(dir, name)).filter((file) => scan.byPath.has(file)).slice(0, 4);
}

function stackOf(evidence: Evidence, scan: ScanResult): Explanation["stack"] {
  const has = (name: string) => scan.files.some((file) => path.posix.basename(file.path) === name);
  const frontends = evidence.apps.filter((app) => app.role === "frontend");
  const backends = evidence.apps.filter((app) => app.role === "backend");

  const languages = [
    scan.files.some((file) => /\.tsx?$/.test(file.path)) && "TypeScript",
    scan.files.some((file) => /\.(js|jsx|mjs|cjs)$/.test(file.path)) && "JavaScript",
    scan.files.some((file) => /\.py$/.test(file.path)) && "Python",
  ].filter(Boolean) as string[];

  const tooling = [
    ...new Set(evidence.apps.map((app) => app.installCommand?.split(" ")[0]).filter(Boolean) as string[]),
    has("tailwind.config.js") || has("tailwind.config.ts") ? "Tailwind CSS" : "",
    has("Dockerfile") ? "Docker" : "",
  ].filter(Boolean);

  const groups: Explanation["stack"] = [
    { category: "Frontend", items: frontends.map((app) => app.framework) },
    { category: "Backend", items: backends.map((app) => app.framework) },
    { category: "Database", items: evidence.database && evidence.database !== "unknown" ? [DATABASE_NAMES[evidence.database]] : [] },
    { category: "Language", items: languages },
    { category: "Tooling", items: tooling },
  ];
  return groups.filter((group) => group.items.length > 0);
}

// Every folder that holds files, shallow first, so the list stays readable.
function folderList(scan: ScanResult): string[] {
  return [...scan.dirs]
    .filter((dir) => dir !== "." && depth(dir) <= 2)
    .filter((dir) => scan.files.some((file) => path.posix.dirname(file.path) === dir))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
}

function fileList(scan: ScanResult): string[] {
  const key = selectKeyFiles(scan);
  const seen = new Set(key);
  const source = scan.files
    .map((file) => file.path)
    .filter((file) => !seen.has(file) && EXPLAINABLE.test(file))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  return [...key, ...source].slice(0, LIMITS.explainFiles * 2);
}

function reasoningOf(evidence: Evidence, services: Service[], scan: ScanResult): Explanation["reasoning"] {
  const steps: Explanation["reasoning"] = [];
  const exists = (files: string[]) => files.filter((file) => scan.byPath.has(file));

  const manifests = [
    ...exists(["package.json", "requirements.txt", "pyproject.toml", "index.html"]),
    ...evidence.apps.flatMap((app) => appFiles(app.dir, scan)),
  ];
  steps.push({
    title: "Read every file in the upload",
    detail: `Listed ${scan.files.length} files. node_modules, build output, and secret files such as .env were left out, so nothing private was read.`,
    files: [...new Set(manifests)].slice(0, 3),
  });

  for (const app of evidence.apps) {
    const commands = [
      app.installCommand && `installs with "${app.installCommand}"`,
      app.buildCommand && `builds with "${app.buildCommand}"`,
      app.outputDirectory && `outputs to ${app.outputDirectory}`,
      app.startCommand && `starts with "${app.startCommand}"`,
    ].filter(Boolean).join(", ");
    steps.push({
      title: `Identified ${app.framework} as the ${app.role} in ${label(app.dir)}`,
      detail: `${app.evidence.join(" ")}${commands ? ` It ${commands}.` : ""}`,
      files: appFiles(app.dir, scan),
    });
  }

  for (const service of services) {
    if (service.role === "database") continue;
    const app = evidence.apps.find((candidate) => candidate.dir === service.rootDirectory && candidate.role === service.role);
    const why = service.role === "frontend"
      ? `${PLATFORM_NAMES[service.platform]} builds the project and then serves the finished files from its network, which is what a frontend needs.`
      : `${PLATFORM_NAMES[service.platform]} keeps a process running and restarts it if it stops, which ${article(app?.framework ?? "backend")} ${app?.framework ?? "backend"} server needs.`;
    steps.push({
      title: `Chose ${PLATFORM_NAMES[service.platform]} for the ${service.role}`,
      detail: why,
      files: appFiles(service.rootDirectory, scan),
    });
  }

  if (evidence.database && evidence.database !== "unknown") {
    const name = DATABASE_NAMES[evidence.database];
    const next = evidence.database === "postgres"
      ? "Neon can create this database and hand back a connection URL for the backend."
      : `Neon only hosts Postgres, so this ${name} database has to be hosted somewhere else and its URL set by hand.`;
    steps.push({
      title: `Found a ${name} database`,
      detail: `${evidence.databaseEvidence ?? ""} ${next}`.trim(),
      files: [
        ...scan.files.filter((file) => file.path.endsWith("schema.prisma")).map((file) => file.path),
        ...evidence.apps.filter((app) => app.role === "backend").flatMap((app) => appFiles(app.dir, scan)),
      ].slice(0, 2),
    });
  }

  if (evidence.envVars.length > 0) {
    steps.push({
      title: `Collected ${evidence.envVars.length} environment variable${evidence.envVars.length === 1 ? "" : "s"}`,
      detail: `The code reads ${evidence.envVars.slice(0, 6).join(", ")}${evidence.envVars.length > 6 ? ", and others" : ""}. The deploy fails or the app misbehaves if these aren't set on the host.`,
      files: exists(scan.files.filter((file) => /\.env\.(example|sample|template)$/.test(file.path)).map((file) => file.path)).slice(0, 1),
    });
  }

  const checks = [
    evidence.localhostFiles.length > 0 && `Found a localhost URL, which stops working once the app is hosted.`,
    evidence.database === "sqlite" && "The database is a local file, so saved data can disappear on redeploy.",
    evidence.unclearReasons.length > 0 && `Open questions: ${evidence.unclearReasons.join(" ")}`,
  ].filter(Boolean) as string[];
  steps.push({
    title: "Checked what breaks after deploying",
    detail: checks.length > 0 ? checks.join(" ") : "No localhost URLs, local-file databases, or missing commands were found.",
    files: evidence.localhostFiles.slice(0, 3),
  });

  return steps.slice(0, 12);
}

function deploymentStepsOf(services: Service[], evidence: Evidence): Explanation["deploymentSteps"] {
  const order = { database: 0, backend: 1, frontend: 2 };
  const sorted = [...services].sort((a, b) => order[a.role] - order[b.role]);
  const backend = sorted.find((service) => service.role === "backend");
  const apiVars = evidence.envVars.filter((name) => /API|BACKEND|SERVER/i.test(name));
  const steps: Explanation["deploymentSteps"] = [];

  for (const service of sorted) {
    if (service.role === "database") {
      steps.push({
        title: "Create the Postgres database on Neon",
        detail: "Do this first. Neon returns a connection URL, and the backend needs it as DATABASE_URL before it can start.",
      });
      continue;
    }

    const commands = [
      service.installCommand && `install: ${service.installCommand}`,
      service.buildCommand && `build: ${service.buildCommand}`,
      service.outputDirectory && `output: ${service.outputDirectory}`,
      service.startCommand && `start: ${service.startCommand}`,
    ].filter(Boolean).join(", ");

    const extra = service.role === "backend"
      ? ` Set ${evidence.envVars.length > 0 ? evidence.envVars.slice(0, 6).join(", ") : "any environment variables the code reads"} here, and copy the live URL when it finishes.`
      : backend
        ? ` Set ${apiVars.length > 0 ? apiVars.join(", ") : "the API URL variable"} to the backend's live URL, not localhost.`
        : "";

    steps.push({
      title: `Deploy the ${service.role} on ${PLATFORM_NAMES[service.platform]} from ${label(service.rootDirectory)}`,
      detail: `${commands ? `Use ${commands}.` : "No build step is needed."}${extra}`,
    });
  }

  if (steps.length > 0) {
    steps.push({
      title: "Open the live URL and check it really works",
      detail: `Load the page${backend ? " and make one request that reaches the backend" : ""}. A successful build doesn't prove the site works.`,
    });
  }
  return steps.slice(0, 8);
}

function rejectedOf(
  services: Service[],
  evidence: Evidence,
  alternatives: { platform: string; why: string }[],
): Explanation["rejected"] {
  const rejected = alternatives.map((option) => ({ option: PLATFORM_NAMES[option.platform as "vercel"] ?? option.platform, why: option.why }));

  if (services.some((service) => service.role === "backend")) {
    rejected.push({
      option: "Vercel for the backend",
      why: "Vercel runs short-lived functions, so a server that must stay running doesn't fit.",
    });
  }
  if (!evidence.database || evidence.database === "unknown") {
    rejected.push({ option: "A managed database", why: "No database library was found, so there is nothing to create." });
  }
  if (evidence.apps.every((app) => app.buildCommand === null) && evidence.apps.length > 0) {
    rejected.push({ option: "A build step", why: "No build script was found, so the files can be served as they are." });
  }
  return rejected.slice(0, 6);
}

export function explainWithRules(input: {
  evidence: Evidence;
  services: Service[];
  scan: ScanResult;
  alternatives: { platform: string; why: string }[];
}): RulesExplanation {
  const { evidence, services, scan } = input;

  const files: Explanation["files"] = [];
  const filesToExplain: string[] = [];
  for (const file of fileList(scan)) {
    const note = fileNote(file);
    if (note && files.length < LIMITS.explainFiles) files.push({ path: file, purpose: note });
    else if (!note && filesToExplain.length < 20) filesToExplain.push(file);
  }

  const folders: Explanation["folders"] = [];
  const foldersToExplain: string[] = [];
  for (const dir of folderList(scan)) {
    const note = FOLDER_NOTES[path.posix.basename(dir).toLowerCase()];
    if (note && folders.length < LIMITS.explainFolders) folders.push({ path: dir, purpose: note });
    else if (!note && foldersToExplain.length < 10) foldersToExplain.push(dir);
  }

  return {
    explanation: {
      stack: stackOf(evidence, scan),
      folders,
      files,
      reasoning: reasoningOf(evidence, services, scan),
      deploymentSteps: deploymentStepsOf(services, evidence),
      rejected: rejectedOf(services, evidence, input.alternatives),
      risks: [],
      source: "rules",
    },
    filesToExplain,
    foldersToExplain,
  };
}
