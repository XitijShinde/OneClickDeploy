import { LIMITS } from "../../config.js";
import { isAiKeyName } from "../../aiStack.js";
import type { Check, Finding } from "../types.js";

// A website that calls an AI provider itself. The key has to be inside the
// website for that to work, and everything in a website is public.

const PUBLIC_PREFIX = /^(VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_)/;
const AI_SDKS = new Set(["openai", "@anthropic-ai/sdk", "@google/generative-ai", "@google/genai", "groq-sdk", "@mistralai/mistralai", "cohere-ai"]);

const EXPLANATION =
  "A website runs in the visitor's browser, so every setting it uses is sent to them. Anyone can copy this key from the page and use your AI credit until it runs out. The AI call has to happen on a backend, which keeps the key private.";
const FIX = "Move the AI call to a small backend (Flask, FastAPI or Express) that reads the key from an environment variable, and have the website call that backend.";

export const browserAiKey: Check = {
  id: "browser-ai-key",
  appliesTo: (context) => context.evidence.apps.some((app) => app.role === "frontend"),
  run(context) {
    const findings: Finding[] = [];
    const reported = new Set<string>();
    const roleOf = new Map(context.files.map((file) => [file.path, file.role]));

    // 1. A public setting named like an AI key, such as VITE_OPENAI_API_KEY.
    for (const ref of context.envRefs) {
      if (findings.length >= LIMITS.findingsPerCheck) break;
      if (!PUBLIC_PREFIX.test(ref.name) || !isAiKeyName(ref.name) || reported.has(ref.name)) continue;
      if (roleOf.get(ref.file) === "backend") continue;
      reported.add(ref.name);
      reported.add(ref.file); // One finding per file is enough.
      findings.push({
        checkId: "browser-ai-key",
        severity: "blocker",
        title: `${ref.name} would be public on the website`,
        file: ref.file,
        line: ref.line,
        evidence: ref.name,
        fix: FIX,
        autoFixable: false,
        plainExplanation: EXPLANATION,
      });
    }

    // 2. An AI library imported by website code.
    for (const file of context.files) {
      if (findings.length >= LIMITS.findingsPerCheck) break;
      if (file.role !== "frontend") continue;
      const sdk = file.imports.find((ref) => !ref.typeOnly && AI_SDKS.has(ref.source));
      if (!sdk || reported.has(file.path)) continue;
      reported.add(file.path);
      findings.push({
        checkId: "browser-ai-key",
        severity: "blocker",
        title: `The website calls ${sdk.source} directly`,
        file: file.path,
        line: sdk.line,
        evidence: (file.lines[sdk.line - 1] ?? sdk.source).trim().slice(0, 200),
        fix: FIX,
        autoFixable: false,
        plainExplanation: EXPLANATION,
      });
    }

    return findings;
  },
};
