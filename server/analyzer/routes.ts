import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type ErrorRequestHandler } from "express";
import multer from "multer";
import { PlanSchema, type Plan } from "../../shared/plan.js";
import { analyzeProject, type AiMode, type ExplainMode } from "./analyze.js";
import { LIMITS, enabledPlatforms } from "./config.js";
import { UnsafeZipError, extractZip } from "./extract.js";

const ANALYZER_VERSION = "3";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ProjectMeta = { hash: string; name: string; withheldSecretFiles: string[] };

export function createAnalyzerRouter(dataDir: string): Router {
  const projectsDir = path.join(dataDir, "projects");
  const cacheDir = path.join(dataDir, "cache");
  const uploadsDir = path.join(dataDir, "uploads");
  for (const dir of [projectsDir, cacheDir, uploadsDir]) fs.mkdirSync(dir, { recursive: true });

  const upload = multer({ dest: uploadsDir, limits: { fileSize: LIMITS.uploadBytes, files: 1 } });
  const router = Router();

  router.post("/projects/upload", upload.single("file"), (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: "Choose a zip file to upload." });
      return;
    }

    const id = crypto.randomUUID();
    const projectDir = path.join(projectsDir, id);
    try {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(req.file.path)).digest("hex");
      const extracted = extractZip(req.file.path, path.join(projectDir, "src"));
      const name = path.basename(req.file.originalname, path.extname(req.file.originalname)).replace(/[^\w.-]/g, "-").slice(0, 100) || "project";
      const meta: ProjectMeta = { hash, name, withheldSecretFiles: extracted.withheldSecretFiles };
      fs.writeFileSync(path.join(projectDir, "meta.json"), JSON.stringify(meta));
      res.status(201).json({ projectId: id });
    } catch (error) {
      fs.rmSync(projectDir, { recursive: true, force: true });
      throw error;
    } finally {
      fs.rmSync(req.file.path, { force: true });
    }
  });

  router.post("/projects/:id/analyze", async (req, res) => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const aiMode: AiMode = req.query.ai === "always" ? "always" : "auto";
    // "explain=ai" is what the "Explain in more detail" button asks for.
    const explain: ExplainMode = req.query.explain === "ai" ? "ai" : "rules";
    const key = crypto.createHash("sha256")
      .update([ANALYZER_VERSION, meta.hash, aiMode, explain, enabledPlatforms().join(",")].join("|"))
      .digest("hex");
    const cachePath = path.join(cacheDir, `${key}.json`);

    // The same zip costs no tokens the second time.
    if (fs.existsSync(cachePath)) {
      const cached = PlanSchema.parse(JSON.parse(fs.readFileSync(cachePath, "utf8")));
      res.json({ ...cached, analysis: { ...cached.analysis, cached: true, inputTokens: 0, outputTokens: 0, claudeCalls: 0 } } satisfies Plan);
      return;
    }

    const plan = await analyzeProject({
      projectDir: path.join(projectsDir, id, "src"),
      projectName: meta.name,
      withheldSecretFiles: meta.withheldSecretFiles,
      aiMode,
      explain,
    });
    // A failed AI explanation isn't worth saving: the next click should retry.
    const explainFailed = explain === "ai" && plan.explanation?.source !== "rules+ai";
    if (!explainFailed) fs.writeFileSync(cachePath, JSON.stringify(plan));
    res.json(plan);
  });

  return router;
}

export const analyzerErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "The zip is too large. The limit is 100 MB." : "The upload couldn't be read." });
    return;
  }
  if (error instanceof UnsafeZipError) {
    res.status(400).json({ error: error.message });
    return;
  }
  console.error("Analyzer error:", error instanceof Error ? error.message : "unknown error");
  res.status(500).json({ error: "Something went wrong while analyzing the project." });
};
