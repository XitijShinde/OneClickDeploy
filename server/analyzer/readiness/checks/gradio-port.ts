import { LIMITS } from "../../config.js";
import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// Gradio listens on 127.0.0.1:7860 unless told otherwise. On a server that
// address can't be reached from outside, so the deploy waits for a port that
// never opens and fails.

const IMPORTS_GRADIO = /^\s*(import\s+gradio\b|from\s+gradio\b)/m;
const LAUNCH = /\.launch\s*\(/;
const LOOK_AHEAD = 6; // Arguments are often spread over the next few lines.

export const gradioPort: Check = {
  id: "gradio-port",
  appliesTo: (context) => context.evidence.apps.some((app) => app.framework === "Gradio"),
  run(context) {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (!file.path.endsWith(".py") || findings.length >= LIMITS.findingsPerCheck) continue;
      const text = file.lines.join("\n");
      if (!IMPORTS_GRADIO.test(text) || /GRADIO_SERVER_NAME/.test(text)) continue;

      const index = file.lines.findIndex((line) => !isCommentLine(line) && LAUNCH.test(line));
      if (index === -1) continue;
      const call = file.lines.slice(index, index + LOOK_AHEAD).join(" ");
      const hasHost = /server_name\s*=/.test(call);
      const hasPort = /server_port\s*=/.test(call);
      if (hasHost && hasPort) continue;

      findings.push({
        checkId: "gradio-port",
        severity: "blocker",
        title: "Gradio only listens on your own computer",
        file: file.path,
        line: index + 1,
        evidence: file.lines[index].trim().slice(0, 200),
        fix: 'Launch with demo.launch(server_name="0.0.0.0", server_port=int(os.environ.get("PORT", 7860))) and add "import os" at the top.',
        autoFixable: false,
        plainExplanation:
          "By default Gradio listens on 127.0.0.1, which means \"this computer only\", on port 7860. The host sends visitors to a different address and port, so it never finds the app and the deploy fails.",
      });
    }

    return findings;
  },
};
