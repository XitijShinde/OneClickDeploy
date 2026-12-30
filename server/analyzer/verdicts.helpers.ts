import type { Plan } from "../../shared/plan.js";
import { deployPlanOf, missingRequired } from "../../client/src/lib/plan.js";
import type { Analysis } from "../../client/src/lib/analysis.js";

// The page's own answer to "is Deploy on?", with these settings typed in.
export function canPressDeploy(plan: Plan, typed: Record<string, string> = {}, vercelConnected = false): boolean {
  return deployPlanOf(plan, vercelConnected, missingRequired(plan, typed)).canDeploy;
}

export const EMPTY_ANALYSIS_FOR_TESTS = { phase: "done" } as Analysis;
