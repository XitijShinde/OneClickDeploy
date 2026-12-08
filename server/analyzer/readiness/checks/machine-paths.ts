import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// A path from your own machine, such as C:\Users\you\project\data.json, exists
// nowhere else. On the host that folder is simply absent.

const MACHINE_PATH = /(?:[A-Za-z]:\\Users\\[^\s"'`,;)]+|\/Users\/[^\s"'`,;)]+)/;

export const machinePaths: Check = {
  id: "machine-paths",
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (file.path.endsWith("package-lock.json")) continue; // Tool-generated, not shipped code.

      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck || isCommentLine(line)) return;
        const match = line.match(MACHINE_PATH);
        if (!match) return;

        findings.push({
          checkId: "machine-paths",
          severity: "blocker",
          title: "A path from your own computer is used in the code",
          file: file.path,
          line: index + 1,
          evidence: match[0].slice(0, 200),
          fix: "Use a path relative to the project, or read the location from an environment variable.",
          autoFixable: false,
          plainExplanation:
            "This folder only exists on your laptop. The server has different folders, so the code can't find the file and crashes.",
        });
      });
    }

    return findings;
  },
};
