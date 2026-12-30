import { LIMITS } from "../../config.js";
import { dirOfFile, joinPath } from "../context.js";
import type { Check, Finding } from "../types.js";

// Windows and macOS ignore capital letters in file names. Linux, which almost
// every host runs, does not. So "./button" finds Button.jsx locally and fails
// the build on the host.

const SUFFIXES = [
  "", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".json", ".css",
  "/index.js", "/index.jsx", "/index.ts", "/index.tsx",
];

export const importCase: Check = {
  id: "import-case",
  appliesTo: (context) => context.files.some((file) => file.imports.length > 0),
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      for (const reference of file.imports) {
        if (findings.length >= LIMITS.findingsPerCheck) return findings;
        if (!reference.source.startsWith(".")) continue;

        const target = joinPath(dirOfFile(file.path), reference.source);
        if (target.startsWith("..")) continue; // Outside the project, not our case.

        const candidates = SUFFIXES.map((suffix) => `${target}${suffix}`);
        if (candidates.some((candidate) => context.scan.byPath.has(candidate))) continue;

        // The file exists, but only if you ignore capital letters.
        const real = candidates
          .map((candidate) => context.realPathByLowercase.get(candidate.toLowerCase()))
          .find(Boolean);
        if (!real) continue; // The file is genuinely absent: a different problem.

        findings.push({
          checkId: "import-case",
          severity: "blocker",
          title: `Import "${reference.source}" doesn't match the file name`,
          file: file.path,
          line: reference.line,
          evidence: `The file on disk is ${real}.`,
          fix: `Change the import to match ${real} exactly, including capital letters.`,
          autoFixable: false,
          plainExplanation:
            "Your computer treats Button.jsx and button.jsx as the same file. The Linux server that builds your project treats them as two different files, so the build stops.",
        });
      }
    }

    return findings;
  },
};
