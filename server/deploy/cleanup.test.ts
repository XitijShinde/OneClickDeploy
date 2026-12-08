import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupOldProjects } from "./cleanup.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-cleanup-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cleanupOldProjects", () => {
  it("removes project directories older than maxAgeMs and keeps recent ones", () => {
    const projectsDir = makeTempDir();
    const oldDir = path.join(projectsDir, "old-project");
    const freshDir = path.join(projectsDir, "fresh-project");
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });

    const now = Date.now();
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldDir, twoHoursAgo, twoHoursAgo);

    const removed = cleanupOldProjects(projectsDir, 60 * 60 * 1000, now);
    expect(removed).toBe(1);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(freshDir)).toBe(true);
  });
});
