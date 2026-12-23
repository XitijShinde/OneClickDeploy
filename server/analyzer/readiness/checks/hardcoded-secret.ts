import { LIMITS } from "../../config.js";
import type { Check, Finding } from "../types.js";

// An API key typed straight into the code. In a website it is published to
// every visitor; in a backend it is copied into the repository we push.
// The key itself never appears in the finding: only its first few letters.

const KEY_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: "Anthropic", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI", pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/ },
  { name: "Google", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Groq", pattern: /\bgsk_[A-Za-z0-9]{20,}/ },
  { name: "Hugging Face", pattern: /\bhf_[A-Za-z0-9]{30,}/ },
  { name: "GitHub", pattern: /\b(?:ghp|github_pat)_[A-Za-z0-9_]{30,}/ },
  { name: "AWS", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack", pattern: /\bxox[bpas]-[A-Za-z0-9-]{20,}/ },
];

// Templates such as .env.example hold placeholders on purpose.
const TEMPLATE = /(^|\/)\.env\.(example|sample|template)$/;

/** The line with every key shortened to its first 6 characters. */
export function maskKeys(line: string): string {
  let masked = line;
  for (const { pattern } of KEY_PATTERNS) {
    masked = masked.replace(new RegExp(pattern.source, "g"), (key) => `${key.slice(0, 6)}…(hidden)`);
  }
  return masked;
}

export const hardcodedSecret: Check = {
  id: "hardcoded-secret",
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (TEMPLATE.test(file.path)) continue;
      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck) return;
        const match = KEY_PATTERNS.find(({ pattern }) => pattern.test(line));
        if (!match) return;

        const inWebsite = file.role === "frontend";
        findings.push({
          checkId: "hardcoded-secret",
          severity: inWebsite ? "blocker" : "warning",
          title: `A ${match.name} key is written in the code`,
          file: file.path,
          line: index + 1,
          evidence: maskKeys(line.trim()).slice(0, 200),
          fix: inWebsite
            ? "Delete the key from the code, create a new one (this one is leaked), and call the AI from a backend that reads it from an environment variable."
            : "Delete the key from the code, create a new one, and read it with os.environ or process.env instead. Then type it on this page.",
          autoFixable: false,
          plainExplanation: inWebsite
            ? "Everything in a website is sent to every visitor's browser, so anyone can open the page source, copy this key and spend your credit."
            : "The code is copied into a repository when it is deployed, and anyone who sees the code can use this key. Keys belong in environment variables, which are kept separate from the code.",
        });
      });
    }

    return findings;
  },
};
