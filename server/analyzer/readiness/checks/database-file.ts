import { LIMITS } from "../../config.js";
import { readCapped } from "../../scan.js";
import type { Check, Finding } from "../types.js";

// A database file or a data dump inside the upload. It is deployed with the
// code, so the server starts with a copy of it, and so does the private
// repository we push to. That is fine for starting data the app needs, but
// not for real users' data, and anything saved after deploy is lost.
//
// The finding names the file and its size. It never shows what is inside.

const SQLITE = /\.(db|db3|sqlite|sqlite3|s3db|sl3)$/i;
const DUMP = /\.(dump|bak|bson|rdb|mdb|accdb)$/i;
const SQL = /\.sql$/i;
const HAS_ROWS = /^\s*(INSERT\s+INTO|COPY\s+[\w."]+.*FROM\s+stdin)/im;

const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`;

export const databaseFile: Check = {
  id: "database-file",
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.scan.files) {
      if (findings.length >= LIMITS.findingsPerCheck || file.size === 0) continue;
      const sqlite = SQLITE.test(file.path);
      // A .sql file with only CREATE TABLE is a schema, not data.
      const dump = DUMP.test(file.path) || (SQL.test(file.path) && HAS_ROWS.test(readCapped(context.scan.root, file.path, 256 * 1024)));
      if (!sqlite && !dump) continue;

      findings.push({
        checkId: "database-file",
        severity: "warning",
        title: sqlite ? "A database file is in the upload" : "A database dump with data is in the upload",
        file: file.path,
        evidence: `${file.path} (${size(file.size)})`,
        fix: sqlite
          ? "If it holds real people's data, delete it from the zip. Keep it only for starting data the app reads. For data users save, use a hosted database such as Neon or MongoDB Atlas and read its address from an environment variable."
          : "Delete the dump from the zip if it holds real people's data. Load it into your hosted database yourself, and keep only the schema (CREATE TABLE) in the project.",
        autoFixable: false,
        plainExplanation: sqlite
          ? "This file is copied to the server, and into the private repository we deploy from, exactly as it is now. Anyone with access to either can read it. The server's disk is also wiped on restart, so anything the app saves into this file after deploy is lost."
          : "The rows in this file are copied to the server and into the private repository we deploy from. If they are real users' details, that is a copy of their personal data you no longer control.",
      });
    }

    return findings;
  },
};
