import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Delete extracted project directories older than maxAgeMs.
 */
export function cleanupOldProjects(
  projectsDir: string,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  now = Date.now(),
): number {
  if (!fs.existsSync(projectsDir)) return 0;

  let removed = 0;
  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(projectsDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Ignore transient filesystem errors during cleanup.
    }
  }
  return removed;
}

/**
 * Run cleanup immediately and then periodically in the background.
 */
export function startProjectCleanup(
  projectsDir: string,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
): () => void {
  cleanupOldProjects(projectsDir, maxAgeMs);
  const timer = setInterval(() => {
    cleanupOldProjects(projectsDir, maxAgeMs);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
