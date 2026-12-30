import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// A hosted app gets a fresh, empty disk every time it restarts or redeploys.
// Anything saved beside the code, including a SQLite file, is lost.

const SQLITE_HINT = /sqlite:\/\/\/|\.sqlite3?\b|\bsqlite3\.connect\(|better-sqlite3|['"][\w./-]+\.db['"]/i;
const DISK_WRITE = /fs\.(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(|\bopen\s*\([^)]*,\s*['"](?:w|a|wb|ab)[+b]*['"]/;
const TEMP_PATH = /['"](?:\/tmp|\.?\/?tmp)\//;

export const localStorageCheck: Check = {
  id: "local-storage",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "backend"),
  run(context) {
    const findings: Finding[] = [];
    const seen = new Set<string>();

    for (const file of context.files) {
      if (file.role === "frontend") continue;

      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck || isCommentLine(line)) return;

        const sqlite = SQLITE_HINT.test(line);
        const writes = !sqlite && DISK_WRITE.test(line) && !TEMP_PATH.test(line);
        if (!sqlite && !writes) return;

        // One finding per file per kind, or a loop over files floods the list.
        const key = `${file.path}:${sqlite ? "sqlite" : "write"}`;
        if (seen.has(key)) return;
        seen.add(key);

        findings.push({
          checkId: "local-storage",
          severity: "warning",
          title: sqlite ? "Data is stored in a SQLite file on disk" : "The app writes files next to its own code",
          file: file.path,
          line: index + 1,
          evidence: line.trim().slice(0, 200),
          fix: sqlite
            ? "Move the data to a hosted Postgres database such as Neon and read its address from DATABASE_URL."
            : "Write to a hosted store, or to /tmp if the file is only needed while the request is being handled.",
          autoFixable: false,
          plainExplanation:
            "The hosting platform gives the app a fresh disk whenever it restarts, sleeps or redeploys, and free services restart often. Whatever was saved to that disk is gone, so saved notes, uploads or accounts quietly disappear.",
        });
      });
    }

    return findings;
  },
};
