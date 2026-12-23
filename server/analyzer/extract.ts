import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { IGNORED_DIRS, LIMITS, isSecretFile } from "./config.js";

export class UnsafeZipError extends Error {}

export type ExtractResult = { fileCount: number; withheldSecretFiles: string[] };

const isSymlink = (attr: number) => ((attr >>> 16) & 0o170000) === 0o120000;

function cleanEntryName(raw: string): string {
  const name = raw.replace(/\\/g, "/");
  const segments = name.split("/");
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name) || segments.includes("..")) {
    throw new UnsafeZipError(`The zip contains an unsafe path: ${raw.slice(0, 100)}`);
  }
  return segments.filter((s) => s && s !== ".").join("/");
}

export function extractZip(zipPath: string, destination: string): ExtractResult {
  let zip: AdmZip;
  try {
    zip = new AdmZip(zipPath);
  } catch {
    throw new UnsafeZipError("This file is not a valid zip.");
  }

  const entries = zip.getEntries();
  if (entries.length > LIMITS.zipEntries) throw new UnsafeZipError("The zip contains too many files.");

  // Check the whole zip before anything is written to disk.
  const kept: { entry: AdmZip.IZipEntry; name: string }[] = [];
  const withheldSecretFiles: string[] = [];
  let declaredBytes = 0;

  for (const entry of entries) {
    const name = cleanEntryName(entry.entryName);
    if (!name || entry.isDirectory || isSymlink(entry.header.attr)) continue;
    if (name.split("/").some((s) => IGNORED_DIRS.has(s))) continue;
    if (isSecretFile(name)) {
      withheldSecretFiles.push(name);
      continue;
    }
    if (entry.header.size > LIMITS.fileBytes) {
      const mb = Math.round(LIMITS.fileBytes / (1024 * 1024));
      throw new UnsafeZipError(
        `${name.slice(0, 100)} is over ${mb} MB, which is too large to deploy. Host it elsewhere, such as Hugging Face Hub, and download it when the app starts.`,
      );
    }
    declaredBytes += entry.header.size;
    kept.push({ entry, name });
  }

  if (kept.length === 0) throw new UnsafeZipError("The zip has no project files.");
  if (kept.length > LIMITS.extractedFiles) throw new UnsafeZipError("The project has too many files.");
  if (declaredBytes > LIMITS.extractedBytes) throw new UnsafeZipError("The project is too large once unzipped.");

  // Zips often wrap everything in one folder, e.g. my-app/ or repo-main/.
  const roots = new Set(kept.map(({ name }) => (name.includes("/") ? name.split("/")[0] : "")));
  const wrapper = roots.size === 1 && !roots.has("") ? `${[...roots][0]}/` : "";
  const strip = (name: string) => (wrapper && name.startsWith(wrapper) ? name.slice(wrapper.length) : name);

  const root = path.resolve(destination);
  fs.mkdirSync(root, { recursive: true });
  let writtenBytes = 0;

  for (const { entry, name } of kept) {
    const target = path.resolve(root, strip(name));
    if (!target.startsWith(root + path.sep)) throw new UnsafeZipError("The zip contains an unsafe path.");

    let data: Buffer;
    try {
      data = entry.getData();
    } catch {
      throw new UnsafeZipError(`A file in the zip could not be read: ${name.slice(0, 100)}`);
    }

    // Don't trust sizes declared in the zip header.
    writtenBytes += data.length;
    if (data.length > LIMITS.fileBytes || writtenBytes > LIMITS.extractedBytes) {
      throw new UnsafeZipError("The project is too large once unzipped.");
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }

  return { fileCount: kept.length, withheldSecretFiles: withheldSecretFiles.map(strip) };
}
