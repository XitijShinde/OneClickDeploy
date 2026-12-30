import { isCommentLine } from "../context.js";
import type { Check, Finding } from "../types.js";

// To deploy a frontend and a backend together we have to tell the frontend
// where its backend ended up. That is only possible if the code reads the
// address from an environment variable, because the address isn't known until
// the backend has been deployed.

// A frontend that never calls an API needs no address for one.
const CALLS_AN_API = /\bfetch\s*\(|\baxios\b|XMLHttpRequest|\$\.ajax|useQuery\s*\(/;

const NOT_SHIPPED = /(^|\/)(tests?|__tests__|cypress|e2e)\/|\.(test|spec|config)\./;

/** "client/src/Record.jsx lines 28, 63", one file per row, within the 300 characters a finding allows. */
function whereToChange(calls: { file: string; line: number }[]): string {
  const byFile = new Map<string, number[]>();
  for (const { file, line } of calls) byFile.set(file, [...(byFile.get(file) ?? []), line]);
  const rows = [...byFile].map(([file, lines]) => `${file} line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}`);
  let text = "";
  for (const [index, row] of rows.entries()) {
    const rest = `\nand ${rows.length - index} more file${rows.length - index === 1 ? "" : "s"}`;
    if (text.length + row.length + 1 + rest.length > 300) return `${text}${rest}`.trim();
    text = text ? `${text}\n${row}` : row;
  }
  return text;
}

export const frontendApiUrl: Check = {
  id: "frontend-api-url",
  appliesTo: (context) =>
    context.evidence.apps.some((app) => app.role === "backend") && context.evidence.apps.some((app) => app.role === "frontend" && !app.servedBy),
  run(context) {
    // A frontend with no backend in the project has nothing to point at.
    if (!context.evidence.apps.some((app) => app.role === "backend")) return [];

    const findings: Finding[] = [];

    for (const app of context.evidence.apps) {
      if (app.role !== "frontend" || app.apiUrlEnvVar || app.servedBy) continue;

      const calls = context.files
        .filter((file) => file.role === "frontend" && file.appDir === app.dir && !NOT_SHIPPED.test(file.path))
        .flatMap((file) => file.lines.map((text, index) => ({ file: file.path, line: index + 1, text })))
        .filter(({ text }) => CALLS_AN_API.test(text) && !isCommentLine(text));
      if (calls.length === 0) continue;

      // The lines that make a request are the ones to change. An import isn't.
      const requests = calls.filter(({ text }) => !/^\s*import\b|require\(/.test(text));
      const toChange = requests.length > 0 ? requests : calls;

      const example =
        app.type === "nextjs" ? "NEXT_PUBLIC_API_URL" : app.type === "react-cra" ? "REACT_APP_API_URL" : "VITE_API_URL";

      findings.push({
        checkId: "frontend-api-url",
        severity: "blocker",
        title: "The frontend has no environment variable for the backend address",
        file: toChange[0].file,
        line: toChange[0].line,
        evidence: whereToChange(toChange),
        fix: `Put the address from ${example} in front of the path in each request listed above, for example fetch(\`\${${app.type === "react-vite" || app.type === "vite-spa" ? "import.meta.env" : "process.env"}.${example}}/api/items\`).`,
        autoFixable: false,
        plainExplanation: `The backend's address only exists once it has been deployed, so it can't be written into the code. We set ${example} for you at build time, but only if the code reads it.`,
      });
    }

    return findings;
  },
};
