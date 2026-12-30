import fs from "node:fs";
import path from "node:path";
import { PlanSchema, type Plan } from "../../shared/plan.js";
import { enabledPlatforms } from "./config.js";

// Deploy uses the very plan the results page showed. Analyzing again could ask
// the AI again and get a different answer, so the page would say yes and the
// server no. The plan is kept on the server, beside the upload, and is never
// taken from the browser, because it decides which commands run.

// Bumped whenever a saved plan would look different, so old ones are redone.
export const ANALYZER_VERSION = "7";

const fileFor = (projectDir: string) => path.join(projectDir, "plan.json");

export function savePlan(projectDir: string, plan: Plan): void {
  try {
    fs.writeFileSync(fileFor(projectDir), JSON.stringify({ version: ANALYZER_VERSION, platforms: enabledPlatforms(), plan }));
  } catch (error) {
    // Deploy then analyzes the project again, as it always could.
    console.error("Couldn't save the plan:", error instanceof Error ? error.message : "unknown error");
  }
}

/** The plan shown for this upload, or null if there's none from this version. */
export function readSavedPlan(projectDir: string): Plan | null {
  try {
    const saved = JSON.parse(fs.readFileSync(fileFor(projectDir), "utf8"));
    if (saved.version !== ANALYZER_VERSION || String(saved.platforms) !== String(enabledPlatforms())) return null;
    return PlanSchema.parse(saved.plan);
  } catch {
    return null;
  }
}
