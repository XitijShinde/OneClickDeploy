import express from "express";
import cors from "cors";

const app = express();

// Only your frontend may call this API once FRONTEND_URL is set on Render.
// Left empty, it allows everyone (fine for a first test).
const frontend = (process.env.FRONTEND_URL || "").replace(/\/$/, "");
app.use(cors({ origin: frontend || "*" }));
app.use(express.json());

const startedAt = Date.now();
// Render sets RENDER=true on every service it runs.
const platform = process.env.RENDER === "true" ? "Render" : "Local computer";
let hits = 0;

app.get("/", (req, res) => res.json({ service: "deploy-check-api", status: "ok" }));
app.get("/health", (req, res) => res.json({ status: "ok" }));

app.get("/api/ping", (req, res) => {
  res.json({
    ok: true,
    platform,
    service: process.env.RENDER_SERVICE_NAME || null,
    node: process.version,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    serverTime: new Date().toISOString(),
    hits,
    corsLockedTo: frontend || "everyone (FRONTEND_URL not set)",
  });
});

app.post("/api/hit", (req, res) => {
  hits += 1;
  res.json({ hits });
});

// Render tells us which port to use through PORT.
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`deploy-check API on port ${port} (${platform})`));
