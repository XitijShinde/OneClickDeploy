import { HEAVY_PYTHON_PACKAGES, type AppCandidate } from "./evidence.js";

// Some backends need system libraries that Render's normal Python build can't
// install, so we generate a Dockerfile and let Render build the image. We never
// run Docker ourselves, and the AI never writes this file: it comes from the
// templates below, so there is nothing to validate afterwards.

export const DOCKERFILE_PATH = "Dockerfile";

// Only these may be installed. A package name from a project file can never
// reach the Dockerfile unless it is listed here.
const ALLOWED_APT_PACKAGES = new Set([
  "libgl1",
  "libglib2.0-0",
  "tesseract-ocr",
  "libtesseract-dev",
  "ffmpeg",
  "cmake",
  "build-essential",
  "poppler-utils",
  "libmagic1",
  "libpango-1.0-0",
  "libpangoft2-1.0-0",
  "libcairo2-dev",
]);

const PYTHON_IMAGE = "python:3.12-slim";

export function aptPackagesFor(heavyPackages: string[]): string[] {
  const packages = new Set<string>();
  for (const name of heavyPackages) {
    for (const apt of HEAVY_PYTHON_PACKAGES[name] ?? []) {
      if (ALLOWED_APT_PACKAGES.has(apt)) packages.add(apt);
    }
  }
  return [...packages].sort();
}

/**
 * Builds a Dockerfile for a backend that needs system packages. Returns null
 * when the app doesn't need one, so the caller can stay on Render's own build.
 */
export function generateDockerfile(app: AppCandidate): string | null {
  if (app.role !== "backend" || app.type !== "python-backend") return null;
  if (!app.startCommand) return null;

  const apt = aptPackagesFor(app.heavyPackages ?? []);
  if (apt.length === 0) return null;

  const requirements = app.installCommand?.match(/^pip install -r ([\w./-]+)$/)?.[1] ?? "requirements.txt";

  // $PORT is left for the shell to fill in, which is why CMD uses sh -c.
  return [
    `FROM ${PYTHON_IMAGE}`,
    "",
    "# System packages this project needs, installed before the Python ones.",
    "RUN apt-get update \\",
    `    && apt-get install -y --no-install-recommends ${apt.join(" ")} \\`,
    "    && rm -rf /var/lib/apt/lists/*",
    "",
    "WORKDIR /app",
    "",
    "ENV PYTHONUNBUFFERED=1 \\",
    "    PIP_NO_CACHE_DIR=1",
    "",
    `COPY ${requirements} ./`,
    `RUN pip install --no-cache-dir -r ${requirements}`,
    "",
    "COPY . .",
    "",
    "# Render sets PORT at run time, so the start command reads it from there.",
    `CMD ["sh", "-c", "${app.startCommand.replaceAll('"', '\\"')}"]`,
    "",
  ].join("\n");
}
