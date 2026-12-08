import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeProject } from "./analyze.js";
import { aptPackagesFor, generateDockerfile } from "./dockerfile.js";
import { collectEvidence } from "./evidence.js";
import { scanProject } from "./scan.js";

const projects = path.resolve(import.meta.dirname, "../../test-projects");

const appIn = (name: string) => {
  const dir = path.join(projects, name);
  const scan = scanProject(dir);
  return collectEvidence(scan, name).apps[0];
};

describe("the apt package allowlist", () => {
  it("maps known packages and ignores anything else", () => {
    expect(aptPackagesFor(["opencv-python"])).toEqual(["libgl1", "libglib2.0-0"]);
    expect(aptPackagesFor(["pytesseract", "ffmpeg-python"])).toEqual(["ffmpeg", "tesseract-ocr"]);
    expect(aptPackagesFor([])).toEqual([]);
  });

  it("can't be talked into installing something arbitrary", () => {
    // A package name taken from a project file can never reach the Dockerfile
    // unless it maps to an allowlisted apt package.
    expect(aptPackagesFor(["curl; rm -rf /", "sudo", "unknown-package"])).toEqual([]);
  });
});

describe("generateDockerfile", () => {
  it("builds a Dockerfile for a project that needs system packages", () => {
    const dockerfile = generateDockerfile(appIn("needs-docker-opencv"))!;

    expect(dockerfile).toContain("FROM python:3.12-slim");
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends libgl1 libglib2.0-0 tesseract-ocr");
    expect(dockerfile).toContain("RUN pip install --no-cache-dir -r requirements.txt");
    // The start command is the plan's own, not a second guess at it.
    expect(dockerfile).toContain('CMD ["sh", "-c", "uvicorn main:api --host 0.0.0.0 --port $PORT"]');
  });

  it("returns nothing for a backend Render can build by itself", () => {
    expect(generateDockerfile(appIn("backend-flask"))).toBeNull();
    expect(generateDockerfile(appIn("fullstack-express"))).toBeNull();
  });
});

describe("the plan", () => {
  it("marks the service as docker and carries the Dockerfile", async () => {
    const plan = await analyzeProject({
      projectDir: path.join(projects, "needs-docker-opencv"),
      projectName: "needs-docker-opencv",
    });
    const backend = plan.services.find((service) => service.role === "backend")!;

    expect(backend.runtime).toBe("docker");
    expect(backend.dockerfilePath).toBe("Dockerfile");
    expect(backend.dockerfile).toContain("tesseract-ocr");
    expect(backend.startCommand).toBe("uvicorn main:api --host 0.0.0.0 --port $PORT");
  });

  it("leaves an ordinary Python backend on Render's own build", async () => {
    const plan = await analyzeProject({
      projectDir: path.join(projects, "backend-flask"),
      projectName: "backend-flask",
    });
    const backend = plan.services.find((service) => service.role === "backend")!;

    expect(backend.runtime).toBe("python");
    expect(backend.dockerfile).toBeUndefined();
    expect(backend.startCommand).toBe("gunicorn app:app --bind 0.0.0.0:$PORT");
  });
});
