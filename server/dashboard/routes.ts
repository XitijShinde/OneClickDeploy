import { Router, type RequestHandler } from "express";
import { createRequireAuth, type AuthMiddlewareOptions } from "../auth/middleware.js";
import {
  createSupabaseDashboardRepository,
  type DashboardRepository,
  type ListProjectsQuery,
  type ProjectLifecycleFilter,
} from "../db/repository.js";
import { NORMALIZED_STATUSES, type EffectiveStatus, type Provider } from "../db/status.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDERS = new Set<Provider>(["vercel", "render"]);
const STATUSES = new Set<EffectiveStatus>([...NORMALIZED_STATUSES, "deleted"]);
const LIFECYCLES = new Set<ProjectLifecycleFilter>(["active", "archived", "deleted", "all"]);

export type DashboardRouterOptions = {
  repo?: DashboardRepository;
  auth?: AuthMiddlewareOptions;
};

function parsePositiveInt(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(max, parsed);
}

export function createDashboardRouter(options: DashboardRouterOptions = {}): Router {
  const repo = options.repo ?? createSupabaseDashboardRepository();
  const requireAuth = createRequireAuth(options.auth);
  const router = Router();

  const requireDb: RequestHandler = (_req, res, next) => {
    if (!repo.isConfigured()) {
      res.status(503).json({
        error: "Dashboard database is not configured on the server yet.",
      });
      return;
    }
    next();
  };

  router.use("/dashboard", requireAuth, requireDb);

  router.get("/dashboard/overview", async (req, res) => {
    try {
      const overview = await repo.getOverview(req.authUser!.id);
      res.json(overview);
    } catch {
      res.status(500).json({ error: "Could not load your dashboard overview." });
    }
  });

  router.get("/dashboard/projects", async (req, res) => {
    const query: ListProjectsQuery = {};

    if (typeof req.query.search === "string") {
      query.search = req.query.search.trim().slice(0, 100);
    }

    if (typeof req.query.provider === "string" && req.query.provider.trim() !== "") {
      const provider = req.query.provider.trim().toLowerCase() as Provider;
      if (!PROVIDERS.has(provider)) {
        res.status(400).json({ error: "Invalid provider filter. Use vercel or render." });
        return;
      }
      query.provider = provider;
    }

    if (typeof req.query.status === "string" && req.query.status.trim() !== "") {
      const status = req.query.status.trim().toLowerCase() as EffectiveStatus;
      if (!STATUSES.has(status)) {
        res.status(400).json({ error: "Invalid status filter." });
        return;
      }
      query.status = status;
    }

    if (typeof req.query.sort === "string" && req.query.sort.trim() !== "") {
      const sort = req.query.sort.trim().toLowerCase();
      if (sort !== "newest" && sort !== "oldest") {
        res.status(400).json({ error: "Invalid sort order. Use newest or oldest." });
        return;
      }
      query.sort = sort;
    }

    if (typeof req.query.lifecycle === "string" && req.query.lifecycle.trim() !== "") {
      const lifecycle = req.query.lifecycle.trim().toLowerCase() as ProjectLifecycleFilter;
      if (!LIFECYCLES.has(lifecycle)) {
        res.status(400).json({ error: "Invalid lifecycle filter. Use active, archived, deleted, or all." });
        return;
      }
      query.lifecycle = lifecycle;
    }

    if (typeof req.query.archived === "string" && req.query.archived.trim() !== "") {
      const archived = req.query.archived.trim().toLowerCase();
      if (archived !== "exclude" && archived !== "include" && archived !== "only") {
        res.status(400).json({ error: "Invalid archived filter. Use exclude, include, or only." });
        return;
      }
      query.archived = archived;
    }

    query.page = parsePositiveInt(req.query.page, 1, 10_000);
    query.pageSize = parsePositiveInt(req.query.pageSize, 10, 50);

    try {
      const result = await repo.listProjects(req.authUser!.id, query);
      res.json(result);
    } catch {
      res.status(500).json({ error: "Could not load your projects." });
    }
  });

  router.get("/dashboard/projects/:id", async (req, res) => {
    const projectId = String(req.params.id);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }

    try {
      const details = await repo.getProjectDetails(req.authUser!.id, projectId);
      if (!details) {
        res.status(404).json({ error: "Project not found." });
        return;
      }
      res.json(details);
    } catch {
      res.status(500).json({ error: "Could not load project details." });
    }
  });

  router.get("/dashboard/projects/:id/deployments", async (req, res) => {
    const projectId = String(req.params.id);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }

    const page = parsePositiveInt(req.query.page, 1, 10_000);
    const pageSize = parsePositiveInt(req.query.pageSize, 10, 50);

    try {
      const result = await repo.getProjectDeployments(req.authUser!.id, projectId, page, pageSize);
      if (!result) {
        res.status(404).json({ error: "Project not found." });
        return;
      }
      res.json(result);
    } catch {
      res.status(500).json({ error: "Could not load deployment history." });
    }
  });

  router.get("/dashboard/projects/:id/operations", async (req, res) => {
    const projectId = String(req.params.id);
    if (!UUID.test(projectId)) {
      res.status(400).json({ error: "Invalid project ID." });
      return;
    }

    const limit = parsePositiveInt(req.query.limit, 15, 50);
    try {
      const project = await repo.getProjectDetails(req.authUser!.id, projectId);
      if (!project) {
        res.status(404).json({ error: "Project not found." });
        return;
      }
      const items = repo.listProjectOperations
        ? await repo.listProjectOperations(req.authUser!.id, projectId, limit)
        : [];
      res.json({ items });
    } catch {
      res.status(500).json({ error: "Could not load project activity." });
    }
  });

  return router;
}
