import path from "node:path";
import { readCapped, type ScanResult } from "./scan.js";
import type { Service } from "../../shared/plan.js";

// Anything else is refused, including chained commands such as "npm i && curl ...".
const ALLOWED_COMMANDS: RegExp[] = [
  /^npm (install|ci)( --include=dev)?$/,
  /^pnpm install$/,
  /^yarn( install)?$/,
  /^bun install$/,
  /^npm start$/,
  /^(npm run|pnpm run|yarn run|yarn|pnpm|bun run) [\w:.-]+$/,
  /^node [\w./-]+\.(js|mjs|cjs)$/,
  /^pip install -r [\w./-]+$/,
  /^python3? [\w./-]+\.py$/,
  /^gunicorn [\w.]+:\w+( --bind 0\.0\.0\.0:\$PORT)?$/,
  // A Flask app factory: gunicorn 'app:create_app()' --bind 0.0.0.0:$PORT
  /^gunicorn '[\w.]+:\w+\(\)' --bind 0\.0\.0\.0:\$PORT$/,
  /^uvicorn [\w.]+:\w+ --host 0\.0\.0\.0 --port \$PORT$/,
  /^streamlit run [\w./-]+\.py --server\.port \$PORT --server\.address 0\.0\.0\.0$/,
];

export function isAllowedCommand(command: string): boolean {
  return !command.includes("..") && ALLOWED_COMMANDS.some((pattern) => pattern.test(command));
}

export function isSafeRelativePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || /^[a-zA-Z]:/.test(value)) return false;
  return !value.split("/").includes("..");
}

const inDir = (dir: string, file: string) => path.posix.normalize(dir === "." ? file : `${dir}/${file}`);

/**
 * What a command needs that isn't in the upload, or null. An AI answer can name
 * a requirements.txt or a server.js that doesn't exist, and that deploy fails.
 */
export function missingFor(command: string, dir: string, scan: ScanResult): string | null {
  const has = (file: string) => scan.byPath.has(inDir(dir, file));

  const file = command.match(/^pip install -r (\S+)$/)?.[1] ?? command.match(/^(?:node|python3?|streamlit run) (\S+\.(?:js|mjs|cjs|py))/)?.[1];
  if (file) return has(file) ? null : file;

  const module = command.match(/^(?:gunicorn|uvicorn) '?([\w.]+):/)?.[1]?.replaceAll(".", "/");
  if (module) return has(`${module}.py`) || has(`${module}/__init__.py`) ? null : `${module}.py`;

  if (/^(npm|pnpm|yarn|bun)\b/.test(command)) {
    if (!has("package.json")) return "package.json";
    const script = command === "npm start" ? "start" : command.match(/^(?:npm|pnpm|yarn|bun) run (\S+)$/)?.[1];
    if (!script) return null;
    try {
      const scripts = JSON.parse(readCapped(scan.root, inDir(dir, "package.json"), 256 * 1024)).scripts ?? {};
      return scripts[script] || (script === "start" && has("server.js")) ? null : `a "${script}" script in package.json`;
    } catch {
      return null; // A broken package.json is reported on its own.
    }
  }
  return null;
}

// Returns every reason a proposed service can't be trusted.
export function validateService(service: Service, scan: ScanResult): string[] {
  const problems: string[] = [];

  const allowedPlatform = { frontend: ["vercel", "render"], backend: ["render"], database: ["neon"] }[service.role];
  if (!allowedPlatform.includes(service.platform)) {
    problems.push(`${service.platform} can't host the ${service.role}.`);
  }

  if (!isSafeRelativePath(service.rootDirectory) || !scan.dirs.has(service.rootDirectory)) {
    problems.push(`The folder "${service.rootDirectory}" doesn't exist in this project.`);
  }

  if (service.outputDirectory !== null && !isSafeRelativePath(service.outputDirectory)) {
    problems.push(`The output folder "${service.outputDirectory}" isn't allowed.`);
  }

  for (const command of [service.installCommand, service.buildCommand, service.startCommand]) {
    if (command !== null && !isAllowedCommand(command)) {
      problems.push(`The command "${command.slice(0, 80)}" isn't allowed.`);
    } else if (command !== null) {
      const missing = missingFor(command, service.rootDirectory, scan);
      if (missing) problems.push(`The command "${command.slice(0, 80)}" needs ${missing}, which isn't in the project.`);
    }
  }

  return problems;
}
