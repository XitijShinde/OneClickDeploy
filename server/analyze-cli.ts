import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "./analyzer/analyze.js";
import { extractZip } from "./analyzer/extract.js";

const args = process.argv.slice(2);
const target = args.find((arg) => !arg.startsWith("--"));
if (!target) {
  console.error("Usage: npm run analyze -- <project.zip or folder> [--ai] [--explain]");
  process.exit(1);
}

const input = path.resolve(process.env.INIT_CWD ?? process.cwd(), target);
const isZip = fs.statSync(input).isFile();
const temp = isZip ? fs.mkdtempSync(path.join(os.tmpdir(), "analyze-")) : null;

try {
  const extracted = temp ? extractZip(input, temp) : { withheldSecretFiles: [] };
  const plan = await analyzeProject({
    projectDir: temp ?? input,
    projectName: path.basename(input, path.extname(input)),
    withheldSecretFiles: extracted.withheldSecretFiles,
    aiMode: args.includes("--ai") ? "always" : "auto",
    explain: args.includes("--explain") ? "ai" : "rules",
  });
  console.log(JSON.stringify(plan, null, 2));
} finally {
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
}
