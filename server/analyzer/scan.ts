import fs from "node:fs";
import path from "node:path";
import { BINARY_EXTENSIONS, IGNORED_DIRS, isSecretFile } from "./config.js";

export type ScanResult = {
  root: string;
  files: { path: string; size: number }[];
  dirs: Set<string>;
  byPath: Set<string>;
};

export function isBinary(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(path.posix.extname(filePath).toLowerCase());
}

export function scanProject(root: string): ScanResult {
  const files: ScanResult["files"] = [];
  const dirs = new Set<string>(["."]);

  const walk = (relative: string) => {
    for (const item of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${item.name}` : item.name;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        dirs.add(child);
        walk(child);
      } else if (item.isFile() && !isSecretFile(child)) {
        files.push({ path: child, size: fs.statSync(path.join(root, child)).size });
      }
    }
  };

  walk("");
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { root, files, dirs, byPath: new Set(files.map((f) => f.path)) };
}

// Reads at most maxBytes, so a huge file can't use up memory or tokens.
export function readBytes(root: string, filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(path.join(root, filePath), "r");
  try {
    const buffer = Buffer.alloc(Math.min(maxBytes, fs.fstatSync(fd).size));
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

// Text files say how they were saved in their first bytes, the BOM. Windows
// PowerShell's "pip freeze > requirements.txt" writes UTF-16, which looks like
// garbage when it's read as UTF-8.
export function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder("utf-8").decode(bytes); // Drops a UTF-8 BOM too.
}

export function readCapped(root: string, filePath: string, maxBytes: number): string {
  return decodeText(readBytes(root, filePath, maxBytes));
}
