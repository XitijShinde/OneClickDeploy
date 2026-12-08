import type { Readiness } from "../../../shared/plan.js";
import type { Finding } from "./types.js";

// One rule, in one place: a blocker means this will break once deployed, a
// warning means it will deploy but something will behave badly.

export function countBySeverity(findings: Finding[]) {
  return {
    blockers: findings.filter((finding) => finding.severity === "blocker").length,
    warnings: findings.filter((finding) => finding.severity === "warning").length,
    info: findings.filter((finding) => finding.severity === "info").length,
  };
}

export function buildVerdict(findings: Finding[]): Pick<Readiness, "verdict" | "score"> {
  const { blockers, warnings } = countBySeverity(findings);

  const verdict = blockers > 0 ? "not_ready" : warnings > 0 ? "ready_with_warnings" : "ready";
  const score = Math.max(0, 100 - 25 * blockers - 5 * warnings);

  return { verdict, score };
}
