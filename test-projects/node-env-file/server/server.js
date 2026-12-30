import cors from "cors";
import express from "express";
import { MongoClient } from "mongodb";

const client = new MongoClient(process.env.ATLAS_URI || "");
const app = express();

app.use(cors());
app.get("/record", async (req, res) => res.json(await client.db("staff").collection("records").find().toArray()));
app.listen(process.env.PORT || 5050);
