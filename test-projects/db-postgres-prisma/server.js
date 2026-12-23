const express = require("express");
const { PrismaClient } = require("@prisma/client");

const app = express();
const prisma = new PrismaClient();

app.get("/", (_req, res) => res.json({ status: "ok" }));
app.get("/notes", async (_req, res) => res.json(await prisma.note.findMany()));

app.listen(process.env.PORT || 3000);
