import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import session from "express-session";
import { analyzerErrorHandler, createAnalyzerRouter } from "./analyzer/routes.js";
import { createAccountCleanupQueue } from "./auth/cleanupQueue.js";
import { deletionCoordinator } from "./auth/deletionLock.js";
import { createCorsMiddleware } from "./auth/middleware.js";
import { createAuthRouter } from "./auth/routes.js";
import { createDashboardRouter } from "./dashboard/routes.js";
import { createSupabaseHostingAccountsRepository } from "./db/hostingAccounts.js";
import { createSupabaseDashboardRepository } from "./db/repository.js";
import { startProjectCleanup } from "./deploy/cleanup.js";
import { createIntegrationRouter, readIntegrationConfigFromEnv } from "./deploy/integration.js";
import { createDeploymentStore } from "./deploy/records.js";
import { createDeployRouter } from "./deploy/routes.js";
import { FileEncryptedTokenStore } from "./deploy/tokenStore.js";
import { createHostingRouter } from "./hosting/routes.js";
import { createProjectsRouter } from "./projects/routes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, "data");
const isProduction = process.env.NODE_ENV === "production";
const app = express();

if (isProduction) app.set("trust proxy", 1);

// The session only remembers which Vercel account a browser connected.
const sessionSecret = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString("hex");
app.use(
  session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: isProduction, maxAge: 7 * 24 * 60 * 60 * 1000 },
  }),
);

// Vercel tokens are encrypted on disk with TOKEN_ENCRYPTION_KEY (local fallback)
// and persisted encrypted in Supabase public.hosting_accounts for signed-in users.
const tokenStore = new FileEncryptedTokenStore(path.join(dataDir, "vercel-tokens.json"));
const hostingRepo = createSupabaseHostingAccountsRepository();
const dashboardRepo = createSupabaseDashboardRepository();
const deploymentStore = createDeploymentStore(dataDir, deletionCoordinator);
const cleanupQueue = createAccountCleanupQueue({
  dataDir,
  deploymentStore,
  tokenStore,
  coordinator: deletionCoordinator,
  isLegacyKeyShared: async (key, userId) => {
    if (!hostingRepo.hasOtherUserWithInstallation) return true;
    return hostingRepo.hasOtherUserWithInstallation(key, userId);
  },
});
// Start durable local cleanup recovery synchronously before background workers
// so pending deleted users are immediately blocked from stale writes.
cleanupQueue.start();

const projectsApi = createProjectsRouter({ repo: dashboardRepo, hostingRepo, store: deploymentStore });

app.use("/api", createCorsMiddleware());
app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});
app.use(
  "/api",
  createAuthRouter(dataDir, {}, { deploymentStore, tokenStore, hostingRepo, dashboardRepo, cleanupQueue, coordinator: deletionCoordinator }),
);
app.use("/api", createDashboardRouter({ repo: dashboardRepo }));
app.use("/api", createHostingRouter({ hostingRepo, tokenStore }));
app.use("/api", projectsApi.router);
app.use("/api", createAnalyzerRouter(dataDir));
app.use(
  "/api",
  createIntegrationRouter({
    tokenStore,
    hostingRepo,
    getConfig: () => {
      const envConfig = readIntegrationConfigFromEnv();
      return { ...envConfig, cookieSecret: envConfig.cookieSecret || sessionSecret };
    },
  }),
);
app.use("/api", createDeployRouter(dataDir, deploymentStore, { tokenStore, hostingRepo, dashboardRepo }));
app.use(analyzerErrorHandler);

// Uploaded source files are removed an hour after upload.
startProjectCleanup(path.join(dataDir, "projects"));

// Best-effort startup recovery for Vercel deployments interrupted by a restart.
if (dashboardRepo.isConfigured() && hostingRepo.isConfigured()) {
  void projectsApi.manager.recoverInterruptedDeployments().catch(() => {});
}

if (isProduction) {
  const clientDist = path.resolve(here, "../client/dist");
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }
}

const port = Number(process.env.PORT ?? 3001);
app.listen(port, () => console.log(`Server running on http://localhost:${port}`));
