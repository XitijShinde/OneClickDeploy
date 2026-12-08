import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { analyzerErrorHandler, createAnalyzerRouter } from "./analyzer/routes.js";
import { createDeployRouter } from "./deploy/routes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});
const dataDir = path.join(here, "data");
app.use("/api", createAnalyzerRouter(dataDir));
app.use("/api", createDeployRouter(dataDir));
app.use(analyzerErrorHandler);

const port = Number(process.env.PORT ?? 3001);
app.listen(port, () => console.log(`Server running on http://localhost:${port}`));
