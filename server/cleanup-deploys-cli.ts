import path from "node:path";
import { fileURLToPath } from "node:url";
import { deleteRepo } from "./deploy/github.js";
import { createDeploymentStore } from "./deploy/records.js";
import { deleteService } from "./deploy/render.js";
import { deleteProject } from "./deploy/vercel.js";

// Test deploys leave a repository and a Render service behind. This removes the
// ones older than a day. The shared fallback service is never touched: that is
// enforced inside deleteService, not just here.
// Projects of signed-in users are kept, because they come back to update them.
// Usage: npm run cleanup-deploys [-- --hours 24] [-- --dry-run] [-- --include-users]
const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const hours = Number(flag("hours") ?? 24);
const dryRun = args.includes("--dry-run");
const includeUsers = args.includes("--include-users");
const cutoff = Date.now() - hours * 60 * 60 * 1000;

const here = path.dirname(fileURLToPath(import.meta.url));
const store = createDeploymentStore(path.join(here, "data"));

const old = store.all().filter((record) => {
  if (record.userId && !includeUsers) return false;
  const started = Date.parse(record.startedAt);
  return Number.isFinite(started) && started < cutoff;
});

console.log(`${store.all().length} deployment(s) on record, ${old.length} to delete (older than ${hours}h${includeUsers ? "" : ", users' projects kept"}).`);
if (dryRun) console.log("Dry run: nothing will be deleted.");

let removed = 0;
let failed = 0;

for (const record of old) {
  for (const service of record.services) {
    if (service.sharedService) {
      console.log(`  keeping the shared demo service from ${record.projectName}`);
      continue;
    }

    // Only projects made with our own Vercel token are recorded with an id,
    // so a visitor's own sites are never touched.
    if (service.serviceId && service.platform === "vercel") {
      console.log(`  ${dryRun ? "would delete" : "deleting"} Vercel project ${service.serviceId}`);
      if (!dryRun) {
        try {
          await deleteProject(process.env.VERCEL_TOKEN ?? "", service.serviceId, process.env.VERCEL_TEAM_ID);
          removed += 1;
        } catch (error) {
          failed += 1;
          console.error(`    ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (service.serviceId) {
      console.log(`  ${dryRun ? "would delete" : "deleting"} Render service ${service.serviceId}`);
      if (!dryRun) {
        try {
          await deleteService(service.serviceId);
          removed += 1;
        } catch (error) {
          failed += 1;
          console.error(`    ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    if (service.repoName) {
      console.log(`  ${dryRun ? "would delete" : "deleting"} GitHub repo ${service.repoName}`);
      if (!dryRun) {
        try {
          await deleteRepo(service.repoName);
          removed += 1;
        } catch (error) {
          failed += 1;
          console.error(`    ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
}

console.log(`\nDeleted ${removed} thing(s).${failed > 0 ? ` ${failed} couldn't be deleted.` : ""}`);
