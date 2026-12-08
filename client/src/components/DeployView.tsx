import { useEffect, useState } from "react";
import type { FriendlyStageName } from "../../../shared/plan";
import type { DeploymentState, ServiceDeploy } from "../lib/deployment";
import { DeployLogs } from "./DeployLogs";
import { FailureCard, SuccessCard } from "./DeployOutcome";
import { Card, PLATFORM_NAMES, ROLE_NAMES, SecondaryButton } from "./shared";

// What a beginner watches while the deploy runs: one card per part of the
// project, each with five plain steps, a timer, and the raw log tucked away.

// Same order as FRIENDLY_STAGES in shared/plan.ts. Importing that value would
// pull the whole validation library into the browser, so it is repeated here.
const FRIENDLY_STAGES: FriendlyStageName[] = ["code", "install", "build", "start", "live"];

const STEP_LABELS: Record<FriendlyStageName, string> = {
  code: "Getting your code ready",
  install: "Installing packages",
  build: "Building",
  start: "Starting your server",
  live: "Live",
};

function Spinner() {
  return (
    <span aria-hidden="true" className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-line border-t-route" />
  );
}

// Ticks once a second while something is running, for the timers.
function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function formatSeconds(total: number): string {
  const seconds = Math.max(0, Math.round(total));
  return seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
}

type StepState = "done" | "current" | "failed" | "waiting";

// A website on Vercel is only files, so there is no server to start.
function stepsFor(service: ServiceDeploy): FriendlyStageName[] {
  return service.platform === "vercel" ? FRIENDLY_STAGES.filter((stage) => stage !== "start") : FRIENDLY_STAGES;
}

function stepStates(service: ServiceDeploy): StepState[] {
  const steps = stepsFor(service);
  if (service.status === "live") return steps.map(() => "done");
  const found = service.stage ? steps.indexOf(service.stage) : 0;
  const reached = found === -1 ? steps.indexOf("build") : found;
  return steps.map((_, index) => {
    if (index < reached) return "done";
    if (index > reached) return "waiting";
    return service.status === "failed" ? "failed" : "current";
  });
}

function StepMark({ state }: { state: StepState }) {
  if (state === "done") return <span className="font-bold text-good">✓</span>;
  if (state === "failed") return <span className="font-bold text-bad">✕</span>;
  if (state === "current") return <Spinner />;
  return <span className="h-2 w-2 rounded-full bg-line" />;
}

function currentMessage(service: ServiceDeploy): string {
  if (service.waking) return "Waiting for your server to answer. A free server can take up to a minute to wake up.";
  if (service.stage === "live") return service.detail;
  return service.message || "Getting ready to start";
}

function Steps({ service }: { service: ServiceDeploy }) {
  const states = stepStates(service);
  return (
    <ol className="mt-4 space-y-3" aria-label={`${ROLE_NAMES[service.role]} progress`}>
      {stepsFor(service).map((stage, index) => (
        <li key={stage} className="flex items-start gap-3">
          <span className="mt-1 flex h-4 w-4 shrink-0 items-center justify-center">
            <StepMark state={states[index]} />
          </span>
          <div>
            <p className={states[index] === "waiting" ? "text-muted" : states[index] === "failed" ? "font-medium text-bad" : "font-medium"}>
              {STEP_LABELS[stage]}
            </p>
            {states[index] === "current" && <p className="text-sm text-muted">{currentMessage(service)}</p>}
            {states[index] === "failed" && <p className="text-sm text-bad">This is where it stopped.</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function ServiceCard({
  service,
  deployment,
  onUploadFixed,
}: {
  service: ServiceDeploy;
  deployment: DeploymentState;
  onUploadFixed: () => void;
}) {
  const [logsOpen, setLogsOpen] = useState(false);
  const running = service.status === "running";
  const now = useNow(running);
  const end = running ? now : (deployment.finishedAt ?? now);
  const seconds = service.summary?.seconds ?? (deployment.startedAt ? (end - deployment.startedAt) / 1000 : 0);

  return (
    <section className="mt-6 border border-line bg-sheet px-4 py-5 sm:px-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-2xl font-bold">
          {ROLE_NAMES[service.role]} on {PLATFORM_NAMES[service.platform]}
        </h2>
        <span className="font-mono text-sm text-muted" aria-label="Time taken">
          {formatSeconds(seconds)}
        </span>
      </div>

      {service.status === "failed" && (
        <div className="mt-4">
          <FailureCard
            diagnosis={service.diagnosis}
            fallbackMessage={deployment.error ?? service.detail}
            onUploadFixed={onUploadFixed}
            onShowLogs={() => setLogsOpen(true)}
          />
        </div>
      )}
      {service.status === "live" && (
        <div className="mt-4">
          <SuccessCard service={service} />
        </div>
      )}

      <Steps service={service} />
      <DeployLogs lines={service.logs} open={logsOpen} onToggle={() => setLogsOpen(!logsOpen)} />
    </section>
  );
}

export function DeployView({
  deployment,
  onUploadFixed,
  onBack,
}: {
  deployment: DeploymentState;
  onUploadFixed: () => void;
  onBack: () => void;
}) {
  const { phase, services, error } = deployment;
  const active = services.filter((service) => service.status !== "skipped");
  const skipped = services.filter((service) => service.status === "skipped");
  const finished = phase === "live" || phase === "failed";

  const heading =
    phase === "starting" ? "Starting the deploy" : phase === "running" ? "Deploying your project" : phase === "live" ? "Your project is live" : "The deploy didn't finish";

  return (
    <div id="deploy" className="mt-10">
      <h2 className="font-display text-3xl font-extrabold">{heading}</h2>

      {phase === "starting" && <p className="mt-2 text-muted">Asking the server to begin.</p>}

      {active.map((service) => (
        <ServiceCard key={service.role} service={service} deployment={deployment} onUploadFixed={onUploadFixed} />
      ))}

      {/* A failure before any service started, such as a refused request. */}
      {phase === "failed" && active.length === 0 && (
        <div className="mt-6">
          <FailureCard fallbackMessage={error} onUploadFixed={onUploadFixed} />
        </div>
      )}

      {skipped.length > 0 && (
        <Card title="Not deployed yet">
          <ul className="space-y-2 text-sm">
            {skipped.map((service) => (
              <li key={service.role}>
                <span className="font-medium">
                  {ROLE_NAMES[service.role]} on {PLATFORM_NAMES[service.platform]}:
                </span>{" "}
                {service.detail}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {finished && (
        <div className="mt-6">
          <SecondaryButton onClick={onBack}>Back to the report</SecondaryButton>
        </div>
      )}
    </div>
  );
}
