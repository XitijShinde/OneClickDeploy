import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "./analyzer/analyze.js";
import { extractZip } from "./analyzer/extract.js";
import { backendsOf, deployAll } from "./deploy/deployAll.js";
import { deleteService } from "./deploy/render.js";

// Deploys one project's backend to Render for real, printing each stage.
// Usage: npm run render-test -- test-projects/backend-flask
//        npm run render-test -- --delete srv-xxxxxxxx
const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const USAGE = [
  "Usage: npm run render-test -- <project.zip or folder>",
  "       npm run render-test -- --delete <service id>",
].join("\n");

async function main(): Promise<number> {
  const toDelete = flag("delete");
  if (toDelete) {
    await deleteService(toDelete);
    console.log(`Deleted ${toDelete}.`);
    return 0;
  }

  const target = args.find((arg) => !arg.startsWith("--"));
  if (!target) {
    console.error(USAGE);
    return 1;
  }

  const input = path.resolve(process.env.INIT_CWD ?? process.cwd(), target);
  const temp = fs.statSync(input).isFile() ? fs.mkdtempSync(path.join(os.tmpdir(), "render-")) : null;

  try {
    if (temp) extractZip(input, temp);
    const projectDir = temp ?? input;
    const projectName = path.basename(input, path.extname(input));

    const plan = await analyzeProject({ projectDir, projectName });
    const backends = backendsOf(plan);

    console.log(`Project: ${projectName} (${plan.projectType})`);
    console.log(`Readiness: ${plan.readiness?.verdict ?? "unknown"} ${plan.readiness?.score ?? ""}`);
    for (const backend of backends) {
      console.log(`Backend in ${backend.rootDirectory}: runtime ${backend.runtime}, start "${backend.startCommand}"`);
    }
    if (backends.length === 0) {
      console.error("This project has no backend for Render to deploy.");
      return 1;
    }
    console.log("");

    const started = Date.now();
    const result = await deployAll({ projectDir, projectName, plan }, (event) => {
      const seconds = Math.round((Date.now() - started) / 1000);
      console.log(`[${String(seconds).padStart(3)}s] ${event.role}/${event.platform} ${event.stage}: ${event.detail}`);
    });

    console.log("");
    for (const service of result.services) {
      console.log(`${service.role}: ${service.url ?? "no URL"}`);
      if (service.serviceId) console.log(`  clean up with: npm run render-test -- --delete ${service.serviceId}`);
      if (service.repoName) console.log(`  and:           npm run push-test -- --delete ${service.repoName}`);
    }

    if (result.error) {
      console.error(`\nFailed: ${result.error.message}`);
      for (const line of (result.error.logs ?? []).slice(-25)) console.error(`  | ${line}`);
      return 1;
    }
    return 0;
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

// Setting exitCode rather than calling process.exit, because exiting while a
// request is still closing can crash Node on Windows.
try {
  process.exitCode = await main();
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
