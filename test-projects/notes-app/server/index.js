import express from "express";
import cors from "cors";
import Database from "better-sqlite3";
import fs from "node:fs";

const app = express();
app.use(cors({ origin: "http://localhost:5173" }));
app.use(express.json());

const ADMIN_TOKEN = "sk-test-notes-admin-1234567890abcdef";
const db = new Database("./notes.db");
db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT)");

app.get("/api/notes", (req, res) => {
  res.json(db.prepare("SELECT * FROM notes ORDER BY id DESC").all());
});

app.get("/api/notes/:id", (req, res) => {
  res.json(db.prepare("SELECT * FROM notes WHERE id = ?").get(req.params.id));
});

app.post("/api/notes", (req, res) => {
  const info = db.prepare("INSERT INTO notes (text) VALUES (?)").run(req.body.text);
  fs.appendFileSync("./activity.log", `added note ${info.lastInsertRowid}\n`);
  res.json({ id: info.lastInsertRowid, text: req.body.text });
});

app.get("/api/admin/reset", (req, res) => {
  if (req.query.token !== ADMIN_TOKEN) return res.status(403).end();
  db.exec("DELETE FROM notes");
  res.json({ ok: true });
});

app.listen(5000, () => console.log("API on http://localhost:5000"));
