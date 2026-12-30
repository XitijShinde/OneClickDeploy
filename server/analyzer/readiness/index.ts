import type { CheckResult, Readiness, Service } from "../../../shared/plan.js";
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

// An "info" finding is a reminder, not a problem, so the check still passed.
function statusOf(findings: Finding[], applies: boolean): CheckResult["status"] {
  if (findings.some((finding) => finding.severity === "blocker")) return "fail";
  if (findings.some((finding) => finding.severity === "warning")) return "warning";
  return applies ? "pass" : "not_applicable";
}

export function runReadiness(scan: ScanResult, evidence: Evidence, checks: Check[] = CHECKS, services: Service[] = []): Readiness {
  const context = buildReadinessContext(scan, evidence, services);

  const findings: Finding[] = [];
  const results: CheckResult[] = [];
  for (const check of checks) {
    try {
      const found = check.run(context);
      findings.push(...found);
      results.push({ id: check.id, status: statusOf(found, check.appliesTo?.(context) ?? true) });
    } catch (error) {
      // One broken check must never fail the whole analysis. It didn't pass
      // either, so it isn't counted.
      results.push({ id: check.id, status: "not_applicable" });
      console.error(`Readiness check "${check.id}" failed:`, error instanceof Error ? error.message : "unknown error");
    }
  }

  const shown = findings.sort(compareFindings).slice(0, LIMITS.totalFindings);
  return { ...buildVerdict(shown), findings: shown, checks: results };
}
