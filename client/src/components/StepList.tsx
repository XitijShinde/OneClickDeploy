import type { Step } from "../lib/analysis";

// The live list of what the server is doing. A spinner while a stage runs, a
// check when it finishes, and whatever detail the server sent with it.

const STAGE_LABELS: Record<string, string> = {
  extract: "Unpacking the zip",
  scan: "Reading the files",
  detect: "Working out the stack",
  readiness: "Checking deploy readiness",
  explain: "Writing the explanation",
  ai: "AI assistance",
};

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-line border-t-route"
    />
  );
}

export function StepList({ steps }: { steps: Step[] }) {
  if (steps.length === 0) return null;

  return (
    <ol className="mt-8 space-y-2" aria-label="Analysis progress">
      {steps.map((step) => {
        const done = step.status === "done";
        return (
          <li key={step.stage} className="flex items-start gap-3">
            <span className="mt-1 flex h-4 w-4 shrink-0 items-center justify-center">
              {done ? <span className="font-bold text-good">✓</span> : <Spinner />}
            </span>
            <span className="min-w-0">
              <span className={done ? "font-medium" : "font-medium text-muted"}>
                {STAGE_LABELS[step.stage] ?? step.stage}
              </span>
              {step.detail && <span className="text-muted"> — {step.detail}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
