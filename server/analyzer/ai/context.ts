import { LIMITS, isSecretFile, isDataFile } from "../config.js";
import { isSafeRelativePath } from "../commands.js";
import { redactSecrets } from "../redact.js";
import { isBinary, readCapped, type ScanResult } from "../scan.js";

// Everything the model is allowed to see about a project is built here, so the
// caps and the secret filtering live in one place.

export function buildFileTree(scan: ScanResult): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const file of scan.files) {
    if (bytes + file.path.length + 1 > LIMITS.fileTreeBytes) {
      lines.push(`... ${scan.files.length - lines.length} more files not shown`);
      break;
    }
    lines.push(file.path);
    bytes += file.path.length + 1;
  }
  return lines.join("\n");
}

// Shares one byte budget across a whole request, so total size stays capped.
export class CodeBudget {
  remaining: number;

  constructor(totalBytes: number = LIMITS.totalCodeBytes) {
    this.remaining = totalBytes;
  }

  read(scan: ScanResult, filePath: string): string | null {
    if (this.remaining < 200) return null;
    const size = Math.min(LIMITS.bytesPerFile, this.remaining);
    const text = redactSecrets(readCapped(scan.root, filePath, size));
    this.remaining -= Buffer.byteLength(text);
    return text;
  }
}

export function isReadable(filePath: string, scan: ScanResult): boolean {
  return (
    isSafeRelativePath(filePath) &&
    scan.byPath.has(filePath) &&
    !isSecretFile(filePath) &&
    !isDataFile(filePath) &&
    !isBinary(filePath)
  );
}

// Reads files until the budget runs out. Records what was sent, so the same
// file is never paid for twice.
export function readFiles(
  scan: ScanResult,
  paths: string[],
  budget: CodeBudget,
  sent: Set<string>,
): Record<string, string> {
  const files: Record<string, string> = {};
  for (const file of paths) {
    if (sent.has(file) || !isReadable(file, scan)) continue;
    const text = budget.read(scan, file);
    if (text === null) break;
    files[file] = text;
    sent.add(file);
  }
  return files;
}

// Drops every path the model made up, so nothing we show points at a file
// that doesn't exist.
export function keepRealPaths(paths: string[], scan: ScanResult): string[] {
  return paths.filter((file) => scan.byPath.has(file) || scan.dirs.has(file));
}
