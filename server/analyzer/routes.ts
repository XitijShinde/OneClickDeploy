import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type ErrorRequestHandler } from "express";
import multer from "multer";
import { PlanSchema, type Plan } from "../../shared/plan.js";
import { analyzeProject, type AiMode, type ExplainMode } from "./analyze.js";
import { LIMITS, enabledPlatforms } from "./config.js";
import { UnsafeZipError, extractZip } from "./extract.js";
import { countBySeverity } from "./readiness/index.js";
import { ANALYZER_VERSION, savePlan } from "./savedPlan.js";
import { addMissingSummary, streamAnalysis, type StreamEvent, type SummaryOptions } from "./stream.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ProjectMeta = {
  hash: string;
  name: string;
  withheldSecretFiles: string[];
  fileCount?: number;
  ownerUserId?: string;
};

// Marks a cached plan as saved, like the POST route does.
function asCached(plan: Plan): Plan {
  return { ...plan, analysis: { ...plan.analysis, cached: true, inputTokens: 0, outputTokens: 0, claudeCalls: 0 } };
}

// A saved analysis still arrives as a stream, so the page behaves the same way.
// If the saved plan has no plain explanation, it is written now and the plan
// with it is returned, so the caller can save it. Otherwise no AI is used.
async function replayCached(
  saved: Plan,
  send: (event: StreamEvent) => void,
  summaryOptions: SummaryOptions,
): Promise<Plan> {
  const plan = asCached(saved);
  send({ event: "step", data: { stage: "extract", status: "done", detail: "Using the saved analysis for this zip" } });

  if (plan.readiness) {
    const counts = countBySeverity(plan.readiness.findings);
    send({
      event: "step",
      data: {
        stage: "readiness",
        status: "done",
        detail: `${counts.blockers} blocker${counts.blockers === 1 ? "" : "s"}, ${counts.warnings} warning${counts.warnings === 1 ? "" : "s"}`,
      },
    });
  }

  const summary = saved.explanation?.plainSummary;
  if (summary) {
    send({ event: "step", data: { stage: "explain", status: "running" } });
    for (const word of summary.split(" ")) send({ event: "explanation_delta", data: { text: `${word} ` } });
    send({ event: "step", data: { stage: "explain", status: "done", detail: "Explanation written" } });
  }

  const completed = summary ? saved : await addMissingSummary(saved, summaryOptions, send);
  const shown = completed === saved ? plan : asCached(completed);

  if (shown.readiness) send({ event: "readiness", data: shown.readiness });
  send({ event: "plan", data: { plan: shown } });
  return completed;
}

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
      const meta: ProjectMeta = {
        hash,
        name,
        withheldSecretFiles: extracted.withheldSecretFiles,
        fileCount: extracted.fileCount,
      };
      fs.writeFileSync(path.join(projectDir, "meta.json"), JSON.stringify(meta));
      if (req.session) {
        const existing = req.session.uploadedProjectIds ?? [];
        req.session.uploadedProjectIds = [...existing.filter((item) => item !== id), id].slice(-20);
        req.session.save(() => {
          res.status(201).json({ projectId: id });
        });
        return;
      }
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
      savePlan(path.join(projectsDir, id), cached);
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
    savePlan(path.join(projectsDir, id), plan);
    res.json(plan);
  });

  // The live version of the route above. Same analysis, reported as it happens.
  router.get("/projects/:id/analyze/stream", async (req, res) => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // Stops a proxy holding the events back.
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");

    // If the browser goes away, stop working on it.
    const controller = new AbortController();
    let open = true;
    req.on("close", () => {
      open = false;
      controller.abort();
    });

    const send = (event: StreamEvent) => {
      if (!open) return;
      // JSON.stringify escapes newlines, which SSE data lines can't contain.
      res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
    };

    const key = crypto.createHash("sha256")
      .update([ANALYZER_VERSION, meta.hash, "stream", enabledPlatforms().join(",")].join("|"))
      .digest("hex");
    const cachePath = path.join(cacheDir, `${key}.json`);

    try {
      if (fs.existsSync(cachePath)) {
        const saved = PlanSchema.parse(JSON.parse(fs.readFileSync(cachePath, "utf8")));
        savePlan(path.join(projectsDir, id), saved); // Before the page can offer Deploy.
        const completed = await replayCached(saved, send, {
          projectDir: path.join(projectsDir, id, "src"),
          signal: controller.signal,
        });
        if (completed !== saved && open) fs.writeFileSync(cachePath, JSON.stringify(completed));
      } else {
        const plan = await streamAnalysis(
          {
            projectDir: path.join(projectsDir, id, "src"),
            projectName: meta.name,
            withheldSecretFiles: meta.withheldSecretFiles,
            fileCount: meta.fileCount,
            signal: controller.signal,
          },
          (event) => {
            // Saved before the page gets it, so Deploy always finds it.
            if (event.event === "plan") savePlan(path.join(projectsDir, id), event.data.plan);
            send(event);
          },
        );
        if (plan && open) fs.writeFileSync(cachePath, JSON.stringify(plan));
      }
    } catch (error) {
      console.error("Stream route failed:", error instanceof Error ? error.message : "unknown error");
      send({ event: "error", data: { message: "Something went wrong while analyzing the project. Try again." } });
    } finally {
      if (open) res.end();
    }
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
