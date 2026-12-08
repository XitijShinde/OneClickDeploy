const express = require("express");

const app = express();

app.get("/api/notes", (req, res) => res.json([{ id: 1, text: "hello" }]));

app.listen(process.env.PORT || 3001);
