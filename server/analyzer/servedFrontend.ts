import path from "node:path";
import type { AppCandidate, Evidence } from "./evidence.js";
import { readCapped, type ScanResult } from "./scan.js";

// Many MERN projects have one server for everything: Express answers /api and
// also hands out the built website with express.static. Then both parts share
// one address, "/api/..." works as written, and splitting them over two hosts
// would break the project. This finds those projects and plans one service.

const SOURCE_BYTES = 128 * 1024;
const SERVER_FILE = /\.(js|mjs|cjs|ts)$/;
const NOT_SHIPPED = /(^|\/)(tests?|__tests__|cypress|e2e|docs?)\/|\.(test|spec)\.|\.config\./;

type Scripts = Record<string, string>;

/** The text between the brackets that open at `start`. */
function argumentAt(text: string, start: number): string {
  let depth = 1;
  for (let index = start; index < Math.min(text.length, start + 400); index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")") depth -= 1;
    if (depth === 0) return text.slice(start, index);
  }
  return "";
}

/** Folders the server hands out with express.static, without any leading "../". */
export function staticFolders(text: string): string[] {
  const code = text.replace(/^\s*\/\/.*$/gm, "");
  const folders: string[] = [];
  for (const match of code.matchAll(/\b(?:express\.static|serveStatic)\s*\(/g)) {
    // A folder kept in a variable is looked up where the variable is made.
    const argument = argumentAt(code, match.index + match[0].length).replace(/[A-Za-z_$][\w$]*/g, (name) => {
      const made = code.match(new RegExp(`(?:const|let|var)\\s+${name.replaceAll("$", "\\$")}\\s*=\\s*([^;\\n]+)`))?.[1];
      return made && /['"`]/.test(made) && !/require\(|import\(/.test(made) ? made : name;
    });
    const parts = [...argument.matchAll(/['"`]([^'"`]*)['"`]/g)].map((part) => part[1].replace(/^\$\{\w+\}/, ""));
    if (parts.length === 0) continue;
    const folder = path.posix.normalize(parts.join("/")).replace(/^(\.{0,2}\/)+/, "").replace(/\/$/, "");
    if (folder && folder !== "." && folder !== "..") folders.push(folder);
  }
  return folders;
}

/** A script with every "npm run other" inside it written out. */
function expandScript(scripts: Scripts, name: string, level = 0): string {
  const text = scripts[name] ?? "";
  if (level > 3) return text;
  return text.replace(/\b(?:npm run|yarn(?: run)?|pnpm(?: run)?) ([\w:.-]+)/g, (whole, other: string) =>
    other !== name && scripts[other] ? `${whole} ${expandScript(scripts, other, level + 1)}` : whole,
  );
}

const mentions = (script: string, folder: string) => new RegExp(`(^|[\\s/"'=])${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([\\s/"';&]|$)`).test(script);

/**
 * The folder one server can run both parts from, or null when it can't: the
 * scripts there must build the website and start this backend.
 */
function hostFolder(backend: AppCandidate, frontend: AppCandidate, scriptsByDir: Map<string, Scripts>): string | null {
  const inside = (dir: string, parent: string) => parent === "." || dir === parent || dir.startsWith(`${parent}/`);
  for (const host of new Set([backend.dir, "."])) {
    const scripts = scriptsByDir.get(host);
    if (!scripts?.build || !inside(frontend.dir, host) || !inside(backend.dir, host)) continue;
    const relative = (dir: string) => (host === "." ? dir : dir.slice(host.length + 1));

    const build = `${expandScript(scripts, "build")} ${scripts.postinstall ?? ""}`;
    if (frontend.dir !== host && !mentions(build, relative(frontend.dir))) continue;
    if (host === backend.dir) return backend.startCommand ? host : null;

    // The server lives one folder down, so the root must install and start it.
    const start = expandScript(scripts, "start");
    if (mentions(start, relative(backend.dir)) && mentions(build, relative(backend.dir)) && /install|\bci\b/.test(build)) return host;
  }
  return null;
}

export function joinServedFrontends(scan: ScanResult, evidence: Evidence, scriptsByDir: Map<string, Scripts>) {
  const frontends = evidence.apps.filter((app) => app.role === "frontend" && app.outputDirectory && app.type !== "nextjs" && app.type !== "static-html");

  for (const backend of evidence.apps.filter((app) => app.type === "node-backend")) {
    const files = scan.files
      .map((file) => file.path)
      .filter((file) => SERVER_FILE.test(file) && !NOT_SHIPPED.test(file) && (backend.dir === "." || file.startsWith(`${backend.dir}/`)))
      .filter((file) => !frontends.some((app) => app.dir !== backend.dir && app.dir !== "." && file.startsWith(`${app.dir}/`)))
      .slice(0, 100);

    for (const file of files) {
      const folders = staticFolders(readCapped(scan.root, file, SOURCE_BYTES));
      const frontend = frontends.find((app) => {
        const built = app.dir === "." ? app.outputDirectory! : `${app.dir}/${app.outputDirectory}`;
        return !app.servedBy && folders.some((folder) => folder === built || (app.dir !== "." && folder.includes("/") && built.endsWith(`/${folder}`)) || (app.dir === backend.dir && folder === app.outputDirectory));
      });
      if (!frontend) continue;

      const host = hostFolder(backend, frontend, scriptsByDir);
      if (host === null) continue;

      if (host !== backend.dir) backend.startCommand = "npm start";
      backend.dir = host;
      backend.buildCommand = "npm run build";
      // Vite is a development package, and it's needed to build the website.
      if (backend.installCommand === "npm install") backend.installCommand = "npm install --include=dev";
      backend.serves = frontend.framework;
      frontend.servedBy = host;
      backend.evidence.push(`${file} serves the built ${frontend.framework} site, so both parts run as one service.`);
      break;
    }
  }
}
