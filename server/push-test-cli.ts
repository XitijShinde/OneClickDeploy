import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractZip } from "./analyzer/extract.js";
import { collectPushFiles, deleteRepo, pushProjectToGitHub } from "./deploy/github.js";

// Does one real push to GitHub, so the bridge can be checked by eye.
// Usage: npm run push-test -- test-projects/backend-flask [--root server]
//        npm run push-test -- --delete ocd-backend-flask-a1b2c3
const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const USAGE = [
  "Usage: npm run push-test -- <project.zip or folder> [--root <folder>]",
  "       npm run push-test -- --delete <repo name>",
].join("\n");

async function main(): Promise<number> {
  const toDelete = flag("delete");
  if (toDelete) {
    await deleteRepo(toDelete);
    console.log(`Deleted ${toDelete}.`);
    return 0;
  }

  const target = args.find((arg) => !arg.startsWith("--") && arg !== flag("root"));
  if (!target) {
    console.error(USAGE);
    return 1;
  }

  const input = path.resolve(process.env.INIT_CWD ?? process.cwd(), target);
  const temp = fs.statSync(input).isFile() ? fs.mkdtempSync(path.join(os.tmpdir(), "push-")) : null;

  try {
    if (temp) extractZip(input, temp);
    const projectDir = temp ?? input;
    const rootDirectory = flag("root") ?? ".";
    const projectName = path.basename(input, path.extname(input));

    const files = collectPushFiles(path.join(projectDir, rootDirectory));
    console.log(`Pushing ${files.length} file(s) from ${rootDirectory} as a private repository...`);
    for (const file of files.slice(0, 20)) console.log(`  ${file.path}`);
    if (files.length > 20) console.log(`  ...and ${files.length - 20} more`);

    const result = await pushProjectToGitHub(projectDir, rootDirectory, projectName);
    console.log(`\nDone. ${result.fileCount} file(s) on branch ${result.branch}.`);
    console.log(result.repoUrl);
    console.log(`\nTo remove it: npm run push-test -- --delete ${result.repoName}`);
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
