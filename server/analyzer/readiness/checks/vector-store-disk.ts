import { detectAiStack } from "../../aiStack.js";
import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// A RAG app that builds its search index on the server's disk. The free disk
// is wiped on every restart, so the index (and every uploaded document) goes
// with it. Loading an index that was committed with the code is fine.

const WRITES_INDEX: { pattern: RegExp; what: string }[] = [
  { pattern: /\bPersistentClient\s*\(/, what: "Chroma saves its data" },
  { pattern: /\bpersist_directory\s*=/, what: "Chroma saves its data" },
  { pattern: /\.persist\s*\(\s*\)/, what: "The vector store saves its data" },
  { pattern: /\.save_local\s*\(/, what: "The FAISS index is saved" },
  { pattern: /\bfaiss\.write_index\s*\(/, what: "The FAISS index is saved" },
  { pattern: /\.storage_context\.persist\s*\(/, what: "The LlamaIndex index is saved" },
];

export const vectorStoreDisk: Check = {
  id: "vector-store-disk",
  appliesTo: (context) => (detectAiStack(context.scan)?.vectorStores.length ?? 0) > 0,
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (!file.path.endsWith(".py") && file.role === "frontend") continue;
      const index = file.lines.findIndex((line) => !isCommentLine(line) && WRITES_INDEX.some(({ pattern }) => pattern.test(line)));
      if (index === -1 || findings.length >= LIMITS.findingsPerCheck) continue;
      const what = WRITES_INDEX.find(({ pattern }) => pattern.test(file.lines[index]))!.what;

      findings.push({
        checkId: "vector-store-disk",
        severity: "warning",
        title: `${what} to the server's disk`,
        file: file.path,
        line: index + 1,
        evidence: file.lines[index].trim().slice(0, 200),
        fix: "Use a hosted vector database with a free tier (Pinecone, Qdrant Cloud or Chroma Cloud), or build the index on your computer, include it in the upload, and only load it when the app starts.",
        autoFixable: false,
        plainExplanation:
          "The free server's disk is wiped whenever it restarts, sleeps or redeploys. The search index, and any documents users uploaded, disappear, so the chatbot suddenly can't find anything.",
      });
    }

    return findings;
  },
};
