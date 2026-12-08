import fs from "node:fs";
import path from "node:path";
import { isSecretFile } from "../analyzer/config.js";

export type ProjectFile = {
  file: string;
  data: string; // base64-encoded file contents
};

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".vercel"]);

function resolveSafeRoot(srcDir: string, rootDirectory: string): string {
  const base = path.resolve(srcDir);
  if (!fs.existsSync(base)) {
    throw new Error("Project source directory does not exist.");
  }
  const realBase = fs.realpathSync(base);

  const normalizedRoot = rootDirectory.trim();
  if (path.isAbsolute(normalizedRoot)) {
    throw new Error("Invalid root directory: absolute paths are not allowed.");
  }

  const target =
    !normalizedRoot || normalizedRoot === "." || normalizedRoot === "./"
      ? base
      : path.resolve(base, normalizedRoot);

  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error("Invalid root directory: path traversal is not allowed.");
  }
  if (!fs.existsSync(target)) {
    throw new Error("Project root directory does not exist.");
  }

  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Invalid root directory: must be a real directory.");
  }

  const realTarget = fs.realpathSync(target);
  if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${path.sep}`)) {
    throw new Error("Invalid root directory: symlink escape is not allowed.");
  }

  return realTarget;
}

/**
 * Walk `<srcDir>/<rootDirectory>` and return deployable files as base64.
 * Skips `node_modules`, `.git`, symlinks, and secret files.
 */
export function readProjectFiles(srcDir: string, rootDirectory = "."): ProjectFile[] {
  const root = resolveSafeRoot(srcDir, rootDirectory);
  const files: ProjectFile[] = [];

  const walk = (relativeDir: string) => {
    const absDir = relativeDir ? path.join(root, relativeDir) : root;
    const entries = fs.readdirSync(absDir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;

      const relPosix = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        walk(relPosix);
        continue;
      }

      if (!entry.isFile()) continue;
      if (isSecretFile(relPosix)) continue;

      // Double-check realpath stays inside root in case of nested symlinks.
      const realFile = fs.realpathSync(absPath);
      if (!realFile.startsWith(`${root}${path.sep}`)) continue;

      const data = fs.readFileSync(realFile).toString("base64");
      files.push({ file: relPosix, data });
    }
  };

  walk("");
  files.sort((a, b) => a.file.localeCompare(b.file));
  return files;
}
