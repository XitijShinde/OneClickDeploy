import type { Diagnosis } from "../../../shared/plan";
import type { ServiceDeploy } from "../lib/deployment";
import { CopyButton, PrimaryButton, SecondaryButton } from "./shared";

// The two endings of a deploy. A failure explains what went wrong and how to
// fix it; a success hands over the live link. All text here comes from the
// server and is rendered as plain text.

function CodeBlock({ title, code }: { title: string; code: string }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted">{title}</p>
        <CopyButton text={code} />
      </div>
      <pre className="mt-1 overflow-auto border border-line bg-sheet p-3 font-mono text-xs whitespace-pre">{code}</pre>
    </div>
  );
}

export function FailureCard({
  diagnosis,
  fallbackMessage,
  onUploadFixed,
  onShowLogs,
}: {
  diagnosis?: Diagnosis;
  fallbackMessage?: string | null;
  onUploadFixed: () => void;
  onShowLogs?: () => void;
}) {
  const where = diagnosis?.file ? `${diagnosis.file}${diagnosis.line ? `, line ${diagnosis.line}` : ""}` : null;

  return (
    <div className="border-2 border-bad bg-bad-soft px-4 py-5 sm:px-5" role="alert">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="font-display text-2xl leading-tight font-extrabold sm:text-3xl">
          {diagnosis?.headline ?? "The deploy didn't finish"}
        </p>
        {diagnosis && (
          <span className="shrink-0 bg-sheet px-2 py-0.5 text-xs font-medium text-muted">
            {diagnosis.source === "rules+ai" ? "Explained by AI" : "Known problem"}
          </span>
        )}
      </div>

      <h3 className="mt-4 font-medium">What happened</h3>
      <p className="mt-1">{diagnosis?.whatHappened ?? fallbackMessage ?? "Something went wrong while deploying."}</p>

      {where && (
        <>
          <h3 className="mt-4 font-medium">Where</h3>
          <p className="mt-1 font-mono text-sm">{where}</p>
        </>
      )}

      {diagnosis && diagnosis.fixSteps.length > 0 && (
        <>
          <h3 className="mt-4 font-medium">How to fix it</h3>
          <ol className="mt-1 list-decimal space-y-1 pl-6">
            {diagnosis.fixSteps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </>
      )}

      {diagnosis?.codeFix && (
        <>
          <h3 className="mt-4 font-medium">
            Corrected code <span className="font-mono text-sm font-normal text-muted">in {diagnosis.codeFix.file}</span>
          </h3>
          <div className="mt-2 flex flex-col gap-3 sm:flex-row">
            <CodeBlock title="Before" code={diagnosis.codeFix.before} />
            <CodeBlock title="After" code={diagnosis.codeFix.after} />
          </div>
        </>
      )}

      {diagnosis?.errorLines && diagnosis.errorLines.length > 0 && !diagnosis.codeFix && (
        <>
          <h3 className="mt-4 font-medium">The error in the log</h3>
          <pre className="mt-1 overflow-auto border border-line bg-sheet p-3 font-mono text-xs whitespace-pre-wrap">
            {diagnosis.errorLines.slice(-4).join("\n")}
          </pre>
        </>
      )}

      <div className="mt-5 flex flex-wrap gap-3">
        <PrimaryButton onClick={onUploadFixed}>Upload fixed project</PrimaryButton>
        {onShowLogs && <SecondaryButton onClick={onShowLogs}>Show technical logs</SecondaryButton>}
      </div>
    </div>
  );
}

export function SuccessCard({ service }: { service: ServiceDeploy }) {
  return (
    <div className="border-2 border-good bg-good-soft px-4 py-5 sm:px-5">
      <p className="font-display text-3xl font-extrabold">
        Your {service.role === "frontend" ? "website" : "backend"} is live!
      </p>
      {service.summary && <p className="mt-2">{service.summary.message}</p>}

      {service.url && (
        <a
          href={service.url}
          target="_blank"
          rel="noreferrer noopener"
          className="mt-4 inline-block cursor-pointer bg-good px-6 py-3 font-medium text-white hover:bg-ink"
        >
          Open your {service.role === "frontend" ? "website" : "backend"}
        </a>
      )}
      {service.url && <p className="mt-2 font-mono text-sm break-all">{service.url}</p>}

      {service.platform === "render" && (
        <p className="mt-4 text-sm text-muted">
          Free backends go to sleep when nobody uses them, so the first visit can take about a minute to answer. After
          that it is quick.
        </p>
      )}
      {service.platform === "vercel" && service.detail.includes("sign in") && (
        <p className="mt-4 text-sm text-caution">{service.detail}</p>
      )}
    </div>
  );
}
