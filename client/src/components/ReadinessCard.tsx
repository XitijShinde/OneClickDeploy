import type { Finding, Readiness } from "../../../shared/plan";
import { Card } from "./shared";

// Will this deploy, and if not, exactly what has to change.

const VERDICTS = {
  not_ready: { label: "Not ready", className: "bg-bad-soft text-bad" },
  ready_with_warnings: { label: "Ready with warnings", className: "bg-caution-soft text-caution" },
  ready: { label: "Ready", className: "bg-good-soft text-good" },
} as const;

const SEVERITIES = {
  blocker: { label: "Blocker", border: "border-bad", text: "text-bad" },
  warning: { label: "Warning", border: "border-caution", text: "text-caution" },
  info: { label: "Note", border: "border-line", text: "text-muted" },
} as const;

const ORDER = { blocker: 0, warning: 1, info: 2 };

function FindingRow({ finding }: { finding: Finding }) {
  const severity = SEVERITIES[finding.severity];

  return (
    <li className={`border-l-4 bg-page px-4 py-3 ${severity.border}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className={`text-xs font-bold uppercase tracking-wide ${severity.text}`}>{severity.label}</span>
        <p className="font-display text-lg font-bold">{finding.title}</p>
      </div>

      {finding.file && (
        <p className="mt-1 font-mono text-xs text-muted">
          {finding.file}
          {finding.line ? `:${finding.line}` : ""}
        </p>
      )}

      {finding.plainExplanation && <p className="mt-2 text-muted">{finding.plainExplanation}</p>}

      <p className="mt-2">
        <span className="font-medium">Fix: </span>
        {finding.fix}
      </p>
    </li>
  );
}

export function ReadinessCard({ readiness }: { readiness: Readiness }) {
  const verdict = VERDICTS[readiness.verdict];
  const findings = [...readiness.findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);

  return (
    <Card title="Deployment readiness" id="readiness">
      <div className="flex flex-wrap items-center gap-4">
        <span className={`px-3 py-1.5 font-display text-lg font-bold ${verdict.className}`}>{verdict.label}</span>
        <span className="font-display text-3xl font-extrabold">
          {readiness.score}
          <span className="text-xl font-bold text-muted">/100</span>
        </span>
      </div>

      {findings.length === 0 ? (
        <p className="mt-4 text-muted">Nothing to fix. Every check passed.</p>
      ) : (
        <ul id="findings" className="mt-5 space-y-3">
          {findings.map((finding, index) => (
            <FindingRow key={`${finding.checkId}-${finding.file ?? ""}-${finding.line ?? index}`} finding={finding} />
          ))}
        </ul>
      )}
    </Card>
  );
}
