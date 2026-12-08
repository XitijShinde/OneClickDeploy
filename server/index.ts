import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import session from "express-session";
import { analyzerErrorHandler, createAnalyzerRouter } from "./analyzer/routes.js";
import { startProjectCleanup } from "./deploy/cleanup.js";
import { createIntegrationRouter } from "./deploy/integration.js";
import { createDeployRouter } from "./deploy/routes.js";
import { FileDeploymentStore } from "./deploy/store.js";
import { FileEncryptedTokenStore } from "./deploy/tokenStore.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const dataDir = path.join(here, "data");
const isProduction = process.env.NODE_ENV === "production";

if (isProduction) {
  app.set("trust proxy", 1);
}

const sessionSecret = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString("hex");
if (!process.env.SESSION_SECRET?.trim()) {
  console.warn("SESSION_SECRET is not set; using an ephemeral secret for this process.");
}

app.use(
  session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: isProduction,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  }),
);

const deployDataDir = path.join(dataDir, "deploy");
const tokenStore = new FileEncryptedTokenStore(path.join(deployDataDir, "tokens.json"));
const deploymentStore = new FileDeploymentStore(path.join(deployDataDir, "deployments.json"));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});
app.use("/api", createAnalyzerRouter(dataDir));
app.use("/api", createIntegrationRouter({ tokenStore }));
app.use("/api", createDeployRouter(dataDir, { store: deploymentStore, tokenStore }));
app.use(analyzerErrorHandler);

startProjectCleanup(path.join(dataDir, "projects"));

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
