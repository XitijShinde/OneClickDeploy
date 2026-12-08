import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import type { DeployEvent, Deployment, Plan } from "../../shared/plan.js";
import { analyzeProject } from "../analyzer/analyze.js";
import { deployAll, type Reporter } from "./deployAll.js";
import { createDeploymentStore, type DeploymentStore } from "./records.js";

// Deploying takes minutes, so the POST returns an id straight away and the work
// carries on in the background. The website follows it on the stream route.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLLOW_MS = 1_000;

type ProjectMeta = { hash: string; name: string; withheldSecretFiles: string[]; fileCount?: number };

export function createDeployRouter(dataDir: string, store: DeploymentStore = createDeploymentStore(dataDir)): Router {
  const projectsDir = path.join(dataDir, "projects");
  const router = Router();

  router.post("/projects/:id/deploy", async (req, res) => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const projectDir = path.join(projectsDir, id, "src");

    // The plan is worked out here, never taken from the request, because it
    // decides which commands run.
    const plan = await analyzeProject({
      projectDir,
      projectName: meta.name,
      withheldSecretFiles: meta.withheldSecretFiles,
    });

    if (!plan.supported) {
      res.status(400).json({ error: "We can't deploy every part of this project yet, so Deploy is turned off." });
      return;
    }
    if (plan.readiness?.verdict === "not_ready") {
      res.status(400).json({ error: "Fix the blockers listed in the readiness card first, then deploy." });
      return;
    }

    const record = store.create(id, meta.name);
    res.status(202).json({ deploymentId: record.id });

    // Deliberately not awaited: the reply has already been sent.
    void runDeployment(record.id, { projectDir, projectName: meta.name, plan, cacheDir: path.join(dataDir, "cache") }, store);
  });

  router.get("/deployments/:id", (req, res) => {
    const record = store.get(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }
    res.json(record satisfies Deployment);
  });

  // The same record, followed live. Same event style as the analyzer's stream.
  router.get("/deployments/:id/stream", (req, res) => {
    const id = String(req.params.id);
    if (!store.get(id)) {
      res.status(404).json({ error: "Deployment not found." });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");

    let open = true;
    // How much of each list has been sent. Logs count from the very first
    // line, because the record drops old lines once there are many.
    const sent = { events: 0, logs: 0, stages: 0, diagnoses: 0, summaries: 0 };

    const send = (event: string, data: unknown) => {
      if (!open) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const tick = () => {
      const record = store.get(id);
      if (!record || !open) return stop();

      for (const event of record.events.slice(sent.events)) send("deploy_event", event);
      sent.events = record.events.length;

      const logs = record.logs ?? [];
      const dropped = record.logsDropped ?? 0;
      for (const line of logs.slice(Math.max(0, sent.logs - dropped))) send("log", { service: line.service, line });
      sent.logs = dropped + logs.length;

      for (const stage of (record.stages ?? []).slice(sent.stages)) send("stage", stage);
      sent.stages = record.stages?.length ?? 0;

      for (const diagnosis of (record.diagnoses ?? []).slice(sent.diagnoses)) send("diagnosis", diagnosis);
      sent.diagnoses = record.diagnoses?.length ?? 0;

      for (const summary of (record.summaries ?? []).slice(sent.summaries)) send("summary", summary);
      sent.summaries = record.summaries?.length ?? 0;

      if (record.status !== "running") {
        send("deploy_done", { status: record.status, services: record.services, error: record.error ?? null });
        stop();
      }
    };

    const timer = setInterval(tick, FOLLOW_MS);
    const stop = () => {
      clearInterval(timer);
      if (open) {
        open = false;
        res.end();
      }
    };

    req.on("close", stop);
    tick(); // Send whatever already happened, without waiting a second.
  });

  return router;
}

/** Runs one deployment, writing everything it learns into the record. */
export async function runDeployment(
  deploymentId: string,
  options: { projectDir: string; projectName: string; plan: Plan; cacheDir?: string },
  store: DeploymentStore,
): Promise<void> {
  const onEvent = (event: DeployEvent) => store.addEvent(deploymentId, event);
  const reporter: Reporter = {
    onLogs: (lines) => store.addLogs(deploymentId, lines),
    onStage: (stage) => store.addStage(deploymentId, stage),
    onDiagnosis: (diagnosis) => store.addDiagnosis(deploymentId, diagnosis),
    onSummary: (summary) => store.addSummary(deploymentId, summary),
  };

  try {
    const result = await deployAll(
      { projectDir: options.projectDir, projectName: options.projectName, plan: options.plan, cacheDir: options.cacheDir },
      onEvent,
      reporter,
    );
    store.finish(deploymentId, { status: result.status, services: result.services, error: result.error });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The deployment stopped unexpectedly.";
    store.finish(deploymentId, { status: "failed", services: [], error: { message: message.slice(0, 600), logs: [] } });
  }
}
