import type { Readiness } from "../../../shared/plan.js";
import { LIMITS } from "../config.js";
import type { Evidence } from "../evidence.js";
import type { ScanResult } from "../scan.js";
import { CHECKS } from "./checks/index.js";
import { buildReadinessContext } from "./context.js";
import type { Check, Finding } from "./types.js";
import { buildVerdict } from "./verdict.js";

export { buildReadinessContext } from "./context.js";
export { CHECKS } from "./checks/index.js";
export { buildVerdict, countBySeverity } from "./verdict.js";
export type { Check, Finding, ReadinessContext } from "./types.js";

const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 };

// Worst first, then by file and line, so the list reads like a to-do list.
function compareFindings(a: Finding, b: Finding): number {
  return (
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.file ?? "").localeCompare(b.file ?? "") ||
    (a.line ?? 0) - (b.line ?? 0)
  );
}

export function runReadiness(scan: ScanResult, evidence: Evidence, checks: Check[] = CHECKS): Readiness {
  const context = buildReadinessContext(scan, evidence);

  const findings: Finding[] = [];
  for (const check of checks) {
    try {
      findings.push(...check.run(context));
    } catch (error) {
      // One broken check must never fail the whole analysis.
      console.error(`Readiness check "${check.id}" failed:`, error instanceof Error ? error.message : "unknown error");
    }
  }

  const shown = findings.sort(compareFindings).slice(0, LIMITS.totalFindings);
  return { ...buildVerdict(shown), findings: shown };
}
