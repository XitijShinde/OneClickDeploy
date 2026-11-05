import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { analyzerErrorHandler, createAnalyzerRouter } from "./analyzer/routes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});
app.use("/api", createAnalyzerRouter(path.join(here, "data")));
app.use(analyzerErrorHandler);

const port = Number(process.env.PORT ?? 3001);
app.listen(port, () => console.log(`Server running on http://localhost:${port}`));
