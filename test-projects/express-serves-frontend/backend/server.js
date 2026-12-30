import express from "express";
import mongoose from "mongoose";
import path from "path";

const app = express();
const __dirname = path.resolve();

app.get("/api/products", (req, res) => res.json([]));

if (process.env.NODE_ENV === "production") {
  app.use(express.static(path.join(__dirname, "/frontend/dist")));
  app.get("*", (req, res) => res.sendFile(path.resolve(__dirname, "frontend", "dist", "index.html")));
}

app.listen(process.env.PORT || 5000, () => mongoose.connect(process.env.MONGO_URI));
