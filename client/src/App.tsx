import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { Explanation, Plan, Service } from "../../shared/plan";
import {
  DeployPanel,
  DeploymentHistory,
  type DeploymentHistoryItem,
  type VercelConnection,
} from "./DeployPanel";

const MAX_BYTES = 100 * 1024 * 1024;
const PLATFORM_NAMES = { vercel: "Vercel", render: "Render", neon: "Neon" } as const;
const ROLE_NAMES = { frontend: "Frontend", backend: "Backend", database: "Database" } as const;

type Status =
  | { name: "idle"; error?: string }
  | { name: "uploading"; fileName: string }
  | { name: "analyzing"; fileName: string }
  | { name: "done"; fileName: string; projectId: string; plan: Plan };

async function postJson<T>(url: string, body?: FormData): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", body });
  } catch {
    throw new Error("The server can't be reached. Start it with npm run dev, then try again.");
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error ?? "The server can't be reached. Start it with npm run dev, then try again.");
  }
  return data as T;
}

export default function App() {
  const [status, setStatus] = useState<Status>({ name: "idle" });
  const [connection, setConnection] = useState<VercelConnection>({ connected: false });
  const [history, setHistory] = useState<DeploymentHistoryItem[]>([]);

  const refreshHistory = useCallback(() => {
    fetch("/api/deployments")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { deployments?: DeploymentHistoryItem[] } | null) => {
        if (data?.deployments) setHistory(data.deployments);
      })
      .catch(() => {});
  }, []);

  const refreshConnection = useCallback(() => {
    fetch("/api/me")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: VercelConnection | null) => {
        const next = data ?? { connected: false };
        setConnection(next);
        if (next.connected) refreshHistory();
        else setHistory([]);
      })
      .catch(() => setConnection({ connected: false }));
  }, [refreshHistory]);

  useEffect(() => {
    refreshConnection();
  }, [refreshConnection]);

  const disconnect = async () => {
    await fetch("/api/integrations/vercel/disconnect", { method: "POST" }).catch(() => {});
    setConnection((prev) => ({ connected: false, allowPastedToken: prev.allowPastedToken }));
    setHistory([]);
  };

  const analyze = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setStatus({ name: "idle", error: `${file.name} isn't a zip file. Choose a .zip file.` });
      return;
    }
    if (file.size > MAX_BYTES) {
      setStatus({ name: "idle", error: "This zip is larger than 100 MB. Remove node_modules and build folders, then zip it again." });
      return;
    }

    try {
      setStatus({ name: "uploading", fileName: file.name });
      const form = new FormData();
      form.append("file", file);
      const { projectId } = await postJson<{ projectId: string }>("/api/projects/upload", form);

      setStatus({ name: "analyzing", fileName: file.name });
      const plan = await postJson<Plan>(`/api/projects/${projectId}/analyze`);
      setStatus({ name: "done", fileName: file.name, projectId, plan });
    } catch (error) {
      setStatus({ name: "idle", error: error instanceof Error ? error.message : "The analysis failed. Try again." });
    }
  };

  return (
    <div className="mx-auto min-h-screen max-w-4xl px-4 py-6 sm:px-8 sm:py-10">
      <header className="mb-10 flex flex-wrap items-center justify-between gap-4 sm:mb-14">
        <span className="font-display text-lg font-bold">One-Click Deploy</span>
        <div className="flex items-center gap-3 text-sm">
          {connection.connected ? (
            <>
              <span className="text-muted">Connected as {connection.accountName ?? "Vercel account"}</span>
              <button
                type="button"
                onClick={disconnect}
                className="cursor-pointer border border-line px-3 py-1.5 font-medium hover:bg-route-soft"
              >
                Disconnect
              </button>
            </>
          ) : (
            <a
              href="/api/integrations/vercel/install"
              className="border border-line px-3 py-1.5 font-medium hover:bg-route-soft"
            >
              Connect Vercel
            </a>
          )}
        </div>
      </header>
      <main>
        {status.name === "idle" && <UploadView error={status.error} onFile={analyze} />}
        {(status.name === "uploading" || status.name === "analyzing") && <WorkingView status={status} />}
        {status.name === "done" && (
          <ResultView
            plan={status.plan}
            fileName={status.fileName}
            projectId={status.projectId}
            connection={connection}
            onConnectionChange={refreshConnection}
            onDeployed={refreshHistory}
            onPlan={(plan) => setStatus({ ...status, plan })}
            onReset={() => setStatus({ name: "idle" })}
          />
        )}
        <DeploymentHistory items={history} />
      </main>
    </div>
  );
}

function UploadView({ error, onFile }: { error?: string; onFile: (file: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) onFile(file);
  };

  return (
    <>
      <h1 className="max-w-2xl font-display text-5xl leading-[1.02] font-extrabold tracking-tight sm:text-7xl">
        See where your project should go live.
      </h1>
      <p className="mt-5 max-w-xl text-lg text-muted">
        Upload a project zip to get a summary, a deployment plan for each part, and the reasoning behind it.
      </p>

      <div
        data-testid="dropzone"
        onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`mt-10 border-2 border-dashed px-6 py-14 text-center transition-colors sm:py-20 ${dragging ? "border-route bg-route-soft" : "border-line bg-sheet"}`}
      >
        <p className="font-display text-2xl font-bold">Drop your zip here</p>
        <button
          type="button"
          onClick={() => input.current?.click()}
          className="mt-5 cursor-pointer bg-route px-6 py-3 font-medium text-white hover:bg-ink"
        >
          Choose zip file
        </button>
        <p className="mt-4 text-sm text-muted">Up to 100 MB. Your .env files are never read.</p>
        <input
          ref={input}
          type="file"
          accept=".zip,application/zip"
          aria-label="Project zip file"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) onFile(file);
          }}
        />
      </div>

      {error && <p role="alert" className="mt-4 font-medium text-bad">{error}</p>}
    </>
  );
}

function WorkingView({ status }: { status: Extract<Status, { name: "uploading" | "analyzing" }> }) {
  return (
    <div role="status">
      <h1 className="font-display text-4xl font-extrabold tracking-tight sm:text-6xl">
        {status.name === "uploading" ? "Uploading your zip" : "Analyzing your project"}
      </h1>
      <p className="mt-4 text-lg text-muted">{status.fileName}</p>
      <div className="route-line is-moving mt-10 h-1 w-full" aria-hidden="true" />
    </div>
  );
}

function StatusBanner({ plan }: { plan: Plan }) {
  const platforms = [...new Set(plan.services.map((service) => PLATFORM_NAMES[service.platform]))].join(", ");
  if (plan.needsReview) {
    return <p className="bg-caution-soft px-4 py-3 font-medium text-caution">This project needs a manual review before deployment.</p>;
  }
  if (plan.supported) {
    return <p className="bg-good-soft px-4 py-3 font-medium text-good">This project can deploy on {platforms}.</p>;
  }
  return <p className="bg-caution-soft px-4 py-3 font-medium text-caution">Analysis finished, but we can't deploy to all of these services yet.</p>;
}

function Command({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="sm:grid sm:grid-cols-[6rem_1fr] sm:gap-3">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="font-mono text-sm">{value}</dd>
    </div>
  );
}

function ServiceRoute({ service }: { service: Service }) {
  const folder = service.rootDirectory === "." ? "Project root" : `${service.rootDirectory}/`;
  const isDatabase = service.role === "database";

  return (
    <li className="border-t border-line py-6">
      <div className="grid grid-cols-[minmax(0,max-content)_minmax(1.5rem,1fr)_auto] items-center gap-3 sm:grid-cols-[8rem_1fr_auto] sm:gap-4">
        <div>
          <p className="font-display text-xl font-bold">{ROLE_NAMES[service.role]}</p>
          {!isDatabase && <p className="text-sm text-muted">{folder}</p>}
        </div>
        <div className="route-line h-1" aria-hidden="true" />
        <p className="bg-route px-3 py-1.5 font-display text-lg font-bold text-white sm:px-4 sm:text-2xl">
          {PLATFORM_NAMES[service.platform]}
        </p>
      </div>
      {!isDatabase && (
        <dl className="mt-4 space-y-1">
          <Command label="Install" value={service.installCommand} />
          <Command label="Build" value={service.buildCommand} />
          <Command label="Start" value={service.startCommand} />
          <Command label="Output" value={service.outputDirectory} />
        </dl>
      )}
    </li>
  );
}

function Section({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <section className="mt-12">
      <h2 className="mb-3 font-display text-2xl font-bold">{title}</h2>
      {lead && <p className="mb-4 max-w-3xl text-muted">{lead}</p>}
      {children}
    </section>
  );
}

function PathList({ paths }: { paths: string[] }) {
  if (paths.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-2">
      {paths.map((path) => (
        <li key={path} className="bg-route-soft px-2 py-0.5 font-mono text-xs">{path}</li>
      ))}
    </ul>
  );
}

function PurposeList({ items }: { items: { path: string; purpose: string }[] }) {
  return (
    <dl className="max-w-3xl divide-y divide-line border-y border-line">
      {items.map((item) => (
        <div key={item.path} className="py-2 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
          <dt className="font-mono text-sm">{item.path}</dt>
          <dd className="text-sm text-muted sm:text-base">{item.purpose}</dd>
        </div>
      ))}
    </dl>
  );
}

function ExplanationView({ explanation }: { explanation: Explanation }) {
  return (
    <>
      {explanation.stack.length > 0 && (
        <Section title="What this project is built with">
          <ul className="max-w-3xl divide-y divide-line border-y border-line">
            {explanation.stack.map((group) => (
              <li key={group.category} className="py-2 sm:grid sm:grid-cols-[9rem_1fr] sm:gap-4">
                <span className="text-sm text-muted">{group.category}</span>
                <span className="font-medium">{group.items.join(", ")}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {explanation.reasoning.length > 0 && (
        <Section title="How we worked this out" lead="Each step names the files it is based on.">
          <ol className="max-w-3xl space-y-5">
            {explanation.reasoning.map((step, index) => (
              <li key={step.title} className="grid grid-cols-[2rem_1fr] gap-3">
                <span className="font-display text-xl font-bold text-route">{index + 1}</span>
                <div>
                  <p className="font-display text-lg font-bold">{step.title}</p>
                  <p className="mt-1 text-muted">{step.detail}</p>
                  <PathList paths={step.files} />
                </div>
              </li>
            ))}
          </ol>
        </Section>
      )}

      {explanation.deploymentSteps.length > 0 && (
        <Section title="Deploy in this order" lead="Each step needs something from the step before it.">
          <ol className="max-w-3xl space-y-5">
            {explanation.deploymentSteps.map((step, index) => (
              <li key={step.title} className="grid grid-cols-[2rem_1fr] gap-3">
                <span className="font-display text-xl font-bold text-route">{index + 1}</span>
                <div>
                  <p className="font-display text-lg font-bold">{step.title}</p>
                  <p className="mt-1 text-muted">{step.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </Section>
      )}

      {explanation.risks.length > 0 && (
        <Section title="What could still break" lead="These pass a build but fail in the browser.">
          <ul className="max-w-3xl space-y-2">
            {explanation.risks.map((risk) => (
              <li key={risk} className="border-l-4 border-caution bg-caution-soft px-4 py-2 text-caution">{risk}</li>
            ))}
          </ul>
        </Section>
      )}

      {explanation.rejected.length > 0 && (
        <Section title="What we ruled out">
          <dl className="max-w-3xl divide-y divide-line border-y border-line">
            {explanation.rejected.map((option) => (
              <div key={option.option} className="py-2 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
                <dt className="font-medium">{option.option}</dt>
                <dd className="text-muted">{option.why}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}

      {(explanation.files.length > 0 || explanation.folders.length > 0) && (
        <details className="mt-12 border-t border-line pt-4">
          <summary className="cursor-pointer font-medium">What each file and folder is for</summary>
          {explanation.folders.length > 0 && (
            <div className="mt-4">
              <h3 className="mb-2 font-display text-lg font-bold">Folders</h3>
              <PurposeList items={explanation.folders} />
            </div>
          )}
          {explanation.files.length > 0 && (
            <div className="mt-6">
              <h3 className="mb-2 font-display text-lg font-bold">Files</h3>
              <PurposeList items={explanation.files} />
            </div>
          )}
        </details>
      )}
    </>
  );
}

function ResultView({ plan, fileName, projectId, connection, onConnectionChange, onDeployed, onPlan, onReset }: {
  plan: Plan;
  fileName: string;
  projectId: string;
  connection: VercelConnection;
  onConnectionChange: () => void;
  onDeployed: () => void;
  onPlan: (plan: Plan) => void;
  onReset: () => void;
}) {
  const [explaining, setExplaining] = useState(false);
  const [explainError, setExplainError] = useState<string>();
  const tokens = plan.analysis.inputTokens + plan.analysis.outputTokens;

  const explainInDetail = async () => {
    setExplaining(true);
    setExplainError(undefined);
    try {
      const next = await postJson<Plan>(`/api/projects/${projectId}/analyze?explain=ai`);
      onPlan(next);
      if (next.explanation?.source !== "rules+ai") {
        setExplainError("We couldn't get an AI explanation. Check that GEMINI_API_KEY is set in .env, then try again. The explanation above still applies.");
      }
    } catch (error) {
      setExplainError(error instanceof Error ? error.message : "The explanation failed. Try again.");
    } finally {
      setExplaining(false);
    }
  };

  return (
    <article>
      <p className="mb-3 text-muted">{fileName}</p>
      <h1 className="font-display text-5xl leading-[1.05] font-extrabold tracking-tight sm:text-6xl">{plan.projectName}</h1>
      <p className="mt-5 max-w-3xl text-xl leading-relaxed">{plan.summary}</p>
      <div className="mt-6"><StatusBanner plan={plan} /></div>
      <DeployPanel
        plan={plan}
        projectId={projectId}
        connection={connection}
        onConnectionChange={onConnectionChange}
        onDeployed={onDeployed}
      />

      <section className="mt-12">
        <h2 className="mb-5 font-display text-2xl font-bold">Where each part should go</h2>
        {plan.services.length > 0 ? (
          <ul className="border-b border-line">
            {plan.services.map((service) => <ServiceRoute key={`${service.role}-${service.rootDirectory}`} service={service} />)}
          </ul>
        ) : (
          <p className="text-muted">We couldn't find a part of this project to deploy.</p>
        )}
      </section>

      {plan.recommendation.reasons.length > 0 && (
        <Section title="Why we recommend this">
          <ul className="max-w-3xl list-disc space-y-1 pl-5">
            {plan.recommendation.reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </Section>
      )}

      {plan.explanation && <ExplanationView explanation={plan.explanation} />}

      {plan.requiredEnvVars.length > 0 && (
        <Section title="Environment variables to set" lead="Your code uses these, so add their values when you deploy.">
          <ul className="flex flex-wrap gap-2">
            {plan.requiredEnvVars.map((name) => <li key={name} className="bg-route-soft px-2.5 py-1 font-mono text-sm">{name}</li>)}
          </ul>
        </Section>
      )}

      {plan.warnings.length > 0 && (
        <Section title="Check before deploying">
          <ul className="max-w-3xl space-y-2">
            {plan.warnings.map((warning) => <li key={warning} className="border-l-4 border-caution bg-caution-soft px-4 py-2 text-caution">{warning}</li>)}
          </ul>
        </Section>
      )}

      {plan.explanation?.source === "rules" && (
        <section className="mt-12 border border-line bg-sheet px-4 py-5 sm:px-6">
          <h2 className="font-display text-xl font-bold">Want a deeper explanation?</h2>
          <p className="mt-2 max-w-2xl text-muted">
            The explanation above comes from our rules and used no AI tokens. The AI can read your
            key files once and explain the parts the rules don't recognize.
          </p>
          <button
            type="button"
            onClick={explainInDetail}
            disabled={explaining}
            className="mt-4 cursor-pointer bg-route px-6 py-3 font-medium text-white hover:bg-ink disabled:cursor-wait disabled:opacity-60"
          >
            {explaining ? "Reading your project…" : "Explain in more detail"}
          </button>
          {explaining && <div className="route-line is-moving mt-5 h-1 w-full" aria-hidden="true" />}
          {explainError && <p role="alert" className="mt-4 font-medium text-bad">{explainError}</p>}
        </section>
      )}

      <details className="mt-12 border-t border-line pt-4">
        <summary className="cursor-pointer font-medium">What we found in your project</summary>
        <ul className="mt-3 max-w-3xl list-disc space-y-1 pl-5 text-muted">
          {plan.evidence.map((line) => <li key={line}>{line}</li>)}
        </ul>
        <p className="mt-3 text-sm text-muted">
          {plan.analysis.cached
            ? "This zip was analyzed before, so the saved result used no AI tokens."
            : tokens === 0
              ? "The analysis used no AI tokens."
              : `The analysis used ${tokens.toLocaleString()} AI tokens${plan.analysis.model ? ` with ${plan.analysis.model}` : ""}.`}
        </p>
      </details>

      <button type="button" onClick={onReset} className="mt-10 cursor-pointer bg-route px-6 py-3 font-medium text-white hover:bg-ink">
        Analyze another zip
      </button>
    </article>
  );
}
