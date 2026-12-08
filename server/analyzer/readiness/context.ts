import { builtinModules } from "node:module";
import path from "node:path";
import { parse } from "@babel/parser";
import { LIMITS } from "../config.js";
import type { Evidence } from "../evidence.js";
import { readCapped, type ScanResult } from "../scan.js";
import type { EnvRef, ImportRef, PackageInfo, ReadinessContext, SourceFile } from "./types.js";

// Built once from the existing scan and evidence. Nothing here re-walks the
// project or re-detects a framework: that work already happened.

const PARSED_FILE = /\.(js|jsx|ts|tsx|mjs|cjs)$/;
const READ_FILE = /\.(js|jsx|ts|tsx|mjs|cjs|json|html|css|ya?ml|toml|py|cfg|ini)$|(^|\/)\.env\.(example|sample|template)$|(^|\/)requirements[\w.-]*\.txt$/;

export const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

const dirOf = (file: string) => (file.includes("/") ? path.posix.dirname(file) : ".");
const inDir = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);

// A line that is only a comment can't break a deployment.
export function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.startsWith("#");
}

// JSON with comments and trailing commas, as tsconfig.json usually has.
function parseLooseJson(text: string): any {
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
  try {
    return JSON.parse(withoutComments.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
}

function parseImports(text: string): ImportRef[] {
  let ast;
  try {
    ast = parse(text, { sourceType: "unambiguous", errorRecovery: true, plugins: ["jsx", "typescript"] });
  } catch {
    return []; // A file we can't parse is not a readiness problem by itself.
  }

  const refs: ImportRef[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.type !== "string") return;

    const line = node.loc?.start?.line ?? 1;
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") {
      if (typeof node.source?.value === "string") {
        refs.push({ source: node.source.value, line, typeOnly: node.importKind === "type" || node.exportKind === "type" });
      }
    } else if (node.type === "CallExpression") {
      const isImport = node.callee?.type === "Import";
      const isRequire = node.callee?.type === "Identifier" && node.callee.name === "require";
      const argument = node.arguments?.[0];
      if ((isImport || isRequire) && argument?.type === "StringLiteral") {
        refs.push({ source: argument.value, line, typeOnly: false });
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "leadingComments" || key === "trailingComments") continue;
      visit(node[key]);
    }
  };

  visit(ast.program);
  return refs;
}

const ENV_PATTERNS: [RegExp, EnvRef["kind"]][] = [
  [/import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g, "import.meta"],
  [/import\.meta\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g, "import.meta"],
  [/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g, "process.env"],
  [/process\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g, "process.env"],
  [/os\.environ(?:\.get\(|\[)\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g, "python"],
  [/os\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g, "python"],
];

function collectEnvRefs(file: SourceFile): EnvRef[] {
  const refs: EnvRef[] = [];
  file.lines.forEach((text, index) => {
    if (isCommentLine(text)) return;
    for (const [pattern, kind] of ENV_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        refs.push({ name: match[1], file: file.path, line: index + 1, kind });
      }
    }
  });
  return refs;
}

// The app folder a file belongs to. The deepest matching app wins, so a file in
// client/src belongs to the client app, not to the project root.
function ownerOf(filePath: string, evidence: Evidence) {
  const owners = evidence.apps
    .filter((app) => app.dir === "." || filePath.startsWith(`${app.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length);
  return owners[0] ?? null;
}

function collectPackages(scan: ScanResult): PackageInfo[] {
  const packages: PackageInfo[] = [];
  for (const file of scan.files) {
    if (path.posix.basename(file.path) !== "package.json") continue;
    const parsed = parseLooseJson(readCapped(scan.root, file.path, 256 * 1024));
    if (!parsed) continue;
    packages.push({
      dir: dirOf(file.path),
      scripts: parsed.scripts && typeof parsed.scripts === "object" ? parsed.scripts : {},
      dependencies: new Set([
        ...Object.keys(parsed.dependencies ?? {}),
        ...Object.keys(parsed.devDependencies ?? {}),
        ...Object.keys(parsed.peerDependencies ?? {}),
        ...Object.keys(parsed.optionalDependencies ?? {}),
      ]),
    });
  }
  return packages.sort((a, b) => b.dir.length - a.dir.length);
}

// Import prefixes such as "@/" that resolve through a config, not node_modules.
function collectAliasPrefixes(scan: ScanResult): string[] {
  const prefixes = new Set<string>();

  for (const name of ["tsconfig.json", "jsconfig.json", "tsconfig.app.json"]) {
    for (const file of scan.files.filter((candidate) => path.posix.basename(candidate.path) === name)) {
      const paths = parseLooseJson(readCapped(scan.root, file.path, 64 * 1024))?.compilerOptions?.paths;
      for (const key of Object.keys(paths ?? {})) prefixes.add(key.replace(/\*$/, ""));
    }
  }

  for (const file of scan.files.filter((candidate) => /(^|\/)(vite|next|webpack|rollup)\.config\.[cm]?[jt]s$/.test(candidate.path))) {
    const text = readCapped(scan.root, file.path, 64 * 1024);
    const block = text.match(/alias\s*:\s*(\{[\s\S]*?\}|\[[\s\S]*?\])/)?.[1] ?? "";
    for (const match of block.matchAll(/['"]([^'"]+)['"]\s*:/g)) prefixes.add(match[1]);
    for (const match of block.matchAll(/find\s*:\s*['"]([^'"]+)['"]/g)) prefixes.add(match[1]);
  }

  return [...prefixes].filter(Boolean);
}

export function buildReadinessContext(scan: ScanResult, evidence: Evidence): ReadinessContext {
  const files: SourceFile[] = [];
  const envRefs: EnvRef[] = [];

  for (const file of scan.files.filter((candidate) => READ_FILE.test(candidate.path)).slice(0, LIMITS.readinessFiles)) {
    const text = readCapped(scan.root, file.path, LIMITS.readinessFileBytes);
    const owner = ownerOf(file.path, evidence);
    const source: SourceFile = {
      path: file.path,
      lines: text.split(/\r?\n/),
      appDir: owner?.dir ?? ".",
      role: owner?.role ?? null,
      imports: PARSED_FILE.test(file.path) ? parseImports(text) : [],
    };
    files.push(source);
    envRefs.push(...collectEnvRefs(source));
  }

  const template = scan.files.find((file) => /(^|\/)\.env\.(example|sample|template)$/.test(file.path));
  const envExample = template
    ? new Set(
        [...readCapped(scan.root, template.path, 32 * 1024).matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)]
          .map((match) => match[1]),
      )
    : null;

  return {
    scan,
    evidence,
    files,
    packages: collectPackages(scan),
    aliasPrefixes: collectAliasPrefixes(scan),
    envExample,
    envRefs,
    realPathByLowercase: new Map(scan.files.map((file) => [file.path.toLowerCase(), file.path])),
  };
}

// Helpers the checks share.

export function nearestPackage(context: ReadinessContext, fileDir: string): PackageInfo | null {
  return context.packages.find((info) => info.dir === "." || fileDir === info.dir || fileDir.startsWith(`${info.dir}/`)) ?? null;
}

// Every package.json from the file's folder up to the root, nearest first.
export function packageChain(context: ReadinessContext, fileDir: string): PackageInfo[] {
  return context.packages.filter((info) => info.dir === "." || fileDir === info.dir || fileDir.startsWith(`${info.dir}/`));
}

export function dirOfFile(filePath: string): string {
  return dirOf(filePath);
}

export function joinPath(dir: string, relative: string): string {
  return path.posix.normalize(inDir(dir, relative)).replace(/^\.\//, "");
}
