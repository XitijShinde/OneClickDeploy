import type { ScanResult } from "./scan.js";
import type { Service } from "../../shared/plan.js";

// Anything else is refused, including chained commands such as "npm i && curl ...".
const ALLOWED_COMMANDS: RegExp[] = [
  /^npm (install|ci)$/,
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
    }
  }

  return problems;
}
