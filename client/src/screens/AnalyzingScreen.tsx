import { TopBar } from "../components/TopBar";
import { Button, Card, Eyebrow, OrbitLoader, StepRow, TypingText, type StepState } from "../components/ui";
import type { Analysis, Step } from "../lib/analysis";
import { formatBytes } from "../lib/screen";

type Props = { analysis: Analysis; onCancel: () => void; onRetry: () => void };

type Row = { label: string; state: StepState; aside?: string };

// The server's stages (extract, scan, detect, readiness, explain, plus "ai"
// when the AI helped) mapped onto the five rows a beginner sees. Adapted: there
// is no "picking hosts" stage, so that row finishes when the plan arrives.
function rowsFor(analysis: Analysis): Row[] {
  const step = (stage: string): Step | undefined => analysis.steps.find((item) => item.stage === stage);
  const finished = analysis.plan !== null;
  const state = (...stages: (Step | undefined)[]): StepState => {
    if (finished || (stages.length > 0 && stages.every((item) => item?.status === "done"))) return "done";
    return stages.some((item) => item?.status === "running") ? "active" : "pending";
  };

  const files = step("scan")?.detail?.match(/\d+/)?.[0];
  const detect = step("detect");
  const found = detect?.status === "done" && detect.detail ? foundLabel(detect.detail) : "Looking for the parts of your project";
  const ai = step("ai")?.detail;

  const rows: Row[] = [
    { label: "Unpacked the zip", state: state(step("extract"), step("scan")), aside: files ? `${files} files` : step("extract")?.detail },
    { label: found, state: state(detect) },
    { label: "Checking what could break after deploy", state: state(step("readiness")), aside: step("readiness")?.detail },
    { label: "Picking the best host for each part", state: finished ? "done" : "pending", aside: ai ? "AI helped" : undefined },
    { label: "Explaining it in plain words", state: state(step("explain")), aside: step("explain")?.detail },
  ];

  // While the stream runs, the first unfinished row is the one being worked on.
  if (analysis.phase !== "error" && !rows.some((row) => row.state === "active")) {
    const next = rows.find((row) => row.state === "pending");
    if (next) next.state = "active";
  }
  return rows;
}

// "Flask backend, postgres database" -> "Found a Flask backend and a postgres database".
function foundLabel(detail: string): string {
  if (/^No /.test(detail)) return detail;
  const parts = detail.split(", ").map((part) => `${/^[aeiou]/i.test(part) ? "an" : "a"} ${part}`);
  return `Found ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}`;
}

export function AnalyzingScreen({ analysis, onCancel, onRetry }: Props) {
  const failed = analysis.phase === "error";
  const rows = rowsFor(analysis);
  const current = rows.find((row) => row.state === "active");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TopBar
        step={1}
        title={analysis.fileName || "Your project"}
        actions={
          <>
            <span className="hidden font-mono text-xs text-muted sm:inline">
              {analysis.fileName} · {formatBytes(analysis.fileSize)}
            </span>
            <Button onClick={onCancel}>{failed ? "Upload a different zip" : "Cancel"}</Button>
          </>
        }
      />

      <main className="mx-auto grid w-full max-w-[1200px] flex-1 items-center gap-14 px-8 pb-10 lg:grid-cols-2">
        <div className="flex flex-col items-center text-center">
          <OrbitLoader />
          {failed ? (
            <div role="alert" className="mt-10">
              <h1 className="text-[28px] font-medium tracking-tight">That didn't finish</h1>
              <p className="mx-auto mt-2 max-w-sm text-muted">{analysis.error}</p>
              <div className="mt-5 flex justify-center gap-3">
                <Button look="primary" onClick={onRetry}>Try again</Button>
              </div>
            </div>
          ) : (
            <>
              <h1 className="shimmer-text mt-10 text-[28px] font-medium tracking-tight">
                {analysis.phase === "uploading" ? "Uploading your zip…" : "Reading your code…"}
              </h1>
              <p className="mt-2 text-muted">
                Usually 5–10 seconds.
                <br />
                Nothing is deployed yet, so you can't break anything.
              </p>
            </>
          )}
          <p role="status" aria-live="polite" className="sr-only">
            {failed ? "The analysis stopped." : current ? current.label : "Finishing up"}
          </p>
        </div>

        <div className="space-y-4">
          <Card className="p-3">
            <ol aria-label="Analysis steps">
              {rows.map((row) => (
                <StepRow key={row.label.startsWith("Found") ? "found" : row.label} state={failed && row.state === "active" ? "failed" : row.state} label={row.label} aside={row.aside} />
              ))}
            </ol>
          </Card>
          <Card className="p-6">
            <Eyebrow>What this project is</Eyebrow>
            {analysis.summary ? (
              <TypingText text={analysis.summary} typing={!analysis.summaryDone && !failed} className="mt-3 line-clamp-6 text-[19px] leading-snug font-medium" />
            ) : (
              <p className="mt-3 text-[19px] leading-snug text-dim">The plain explanation appears here as it is written.</p>
            )}
          </Card>
        </div>
      </main>
    </div>
  );
}
