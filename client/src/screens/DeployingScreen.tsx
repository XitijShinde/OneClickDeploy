import { useEffect, useState } from "react";
import type { FriendlyStageName, Plan } from "../../../shared/plan";
import { TechLogs } from "../components/TechLogs";
import { TopBar } from "../components/TopBar";
import {
  Button,
  Card,
  Chip,
  CopyButton,
  DiffBlock,
  Icon,
  LiveDot,
  OrbitLoader,
  Spinner,
  StepRow,
  type StepState,
} from "../components/ui";
import type { DeploymentState, ServiceDeploy } from "../lib/deployment";
import { PLATFORM_NAMES, ROLE_NAMES, folderOf } from "../lib/plan";
import { formatSeconds } from "../lib/screen";

type Props = {
  deployment: DeploymentState;
  plan: Plan | null; // Missing after a page refresh; the record has everything else.
  onUploadFixed: () => void;
  onBack: (() => void) | null;
};

// Applying a fix on the server isn't built yet; behind VITE_MOCK_UI=true only.
const MOCK_UI = import.meta.env.VITE_MOCK_UI === "true";

// Same order as FRIENDLY_STAGES in shared/plan.ts. Importing that value would
// pull the validation library into the browser, so it is repeated here.
const STAGES: FriendlyStageName[] = [
  "code",
  "install",
  "build",
  "start",
  "live",
];
const LABELS: Record<FriendlyStageName, { doing: string; done: string }> = {
  code: { doing: "Getting your code ready", done: "Got your code ready" },
  install: {
    doing: "Installing packages",
    done: "Installed the packages it needs",
  },
  build: { doing: "Building", done: "Built it" },
  start: {
    doing: "Starting your server",
    done: "Started your server and checked it answers",
  },
  live: { doing: "Going live", done: "Live" },
};

// A website on Vercel is only files, so there is no server to start.
const stagesFor = (service: ServiceDeploy) =>
  service.platform === "vercel"
    ? STAGES.filter((stage) => stage !== "start")
    : STAGES;

function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function progressOf(service: ServiceDeploy): number {
  if (service.status === "live") return 1;
  const stages = stagesFor(service);
  const reached = service.stage
    ? Math.max(0, stages.indexOf(service.stage))
    : 0;
  return (reached + 0.5) / stages.length;
}

export function DeployingScreen({
  deployment,
  plan,
  onUploadFixed,
  onBack,
}: Props) {
  const { phase, services, error } = deployment;
  const running = phase === "starting" || phase === "running";
  const now = useNow(running);
  const elapsed = deployment.startedAt
    ? ((running ? now : (deployment.finishedAt ?? now)) -
        deployment.startedAt) /
      1000
    : 0;

  const active = services.filter((service) => service.status !== "skipped");
  const skipped = services.filter((service) => service.status === "skipped");
  const live = active.filter((service) => service.status === "live");
  const failed = active.find((service) => service.status === "failed");

  // Refused or lost before any part began, so there is no progress to show.
  const notStarted = phase === "failed" && active.length === 0;

  const headline = failed
    ? `${ROLE_NAMES[failed.role]} needs a fix`
    : running
      ? phase === "starting"
        ? "Starting the deploy"
        : "Deploying"
      : notStarted
        ? "Not started"
        : "Finished";
  const note =
    failed && live.length > 0
      ? `Your ${live.map((service) => ROLE_NAMES[service.role].toLowerCase()).join(" and ")} is safe and stays online while you fix the ${ROLE_NAMES[failed.role].toLowerCase()}.`
      : running
        ? "Refreshing this page is safe. It picks up where it left off."
        : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TopBar
        step={2}
        title={plan?.projectName ?? deployment.projectName ?? "Your project"}
        meta="Deploy"
        actions={
          <>
            <span
              className="font-mono text-sm text-muted"
              aria-label="Time so far"
            >
              {formatSeconds(elapsed)}
            </span>
            {!running && onBack && (
              <Button onClick={onBack}>Back to results</Button>
            )}
            {!running && (
              <Button onClick={onUploadFixed}>Upload a new zip</Button>
            )}
          </>
        }
      />

      <main className="mx-auto flex w-full max-w-[1320px] min-h-0 flex-1 flex-col gap-4 px-8 pb-8">
        <Card className="grid shrink-0 items-center gap-4 px-6 py-4 lg:grid-cols-[1fr_300px]">
          <div>
            <div className="flex items-baseline justify-between gap-4">
              <p className="font-medium">
                {notStarted ? "Nothing was deployed" : `${live.length} of ${active.length || "…"} part${active.length === 1 ? "" : "s"} live`}
              </p>
              <p
                className={`text-sm ${failed || notStarted ? "text-bad-text" : "text-muted"}`}
                role="status"
                aria-live="polite"
              >
                {headline}
              </p>
            </div>
            <div className="mt-3 flex gap-1.5" aria-hidden="true">
              {(active.length ? active : [null]).map((service, index) => (
                <span
                  key={service?.role ?? index}
                  className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2"
                >
                  <span
                    className={`block h-full rounded-full transition-[width] duration-500 ${service?.status === "failed" ? "bg-bad" : service?.status === "live" ? "bg-accent" : "bg-accent opacity-50"}`}
                    style={{
                      width: service
                        ? `${(service.status === "failed" ? 1 : progressOf(service)) * 100}%`
                        : notStarted ? "0%" : "4%",
                    }}
                  />
                </span>
              ))}
            </div>
          </div>
          <p className="text-sm text-muted">
            {note}
            {skipped.map((service) => (
              <span key={service.role} className="block">
                Not deployed: {ROLE_NAMES[service.role].toLowerCase()} on{" "}
                {PLATFORM_NAMES[service.platform]}. {service.detail}
              </span>
            ))}
          </p>
        </Card>

        {/* A failure before any service started, such as a refused request. */}
        {phase === "failed" && active.length === 0 && (
          <Card className="border-bad-line p-6" label="Deploy failed">
            <p className="text-xl font-medium">The deploy didn't start</p>
            <p className="mt-2 text-muted">{error}</p>
          </Card>
        )}

        {deployment.historySaved === false && deployment.persistenceWarning && (
          <p
            role="note"
            className="rounded-row border border-warn-line bg-warn-bg px-4 py-2.5 text-sm text-warn-text"
          >
            {deployment.persistenceWarning}
          </p>
        )}

        <div
          className={`grid min-h-0 flex-1 gap-4 ${active.length > 1 ? "lg:grid-cols-2" : ""}`}
        >
          {active.map((service) => (
            <ServiceCard
              key={service.role}
              wide={active.length === 1}
              service={service}
              folder={folderFor(plan, service)}
              startedAt={deployment.startedAt}
              fallbackError={error}
              onUploadFixed={onUploadFixed}
            />
          ))}
        </div>
      </main>
    </div>
  );
}

function folderFor(plan: Plan | null, service: ServiceDeploy): string | null {
  const match = plan?.services.find((item) => item.role === service.role);
  return match ? folderOf(match) : null;
}

function ServiceCard({
  wide,
  service,
  folder,
  startedAt,
  fallbackError,
  onUploadFixed,
}: {
  wide: boolean; // The only card on screen: steps sit beside the outcome.
  service: ServiceDeploy;
  folder: string | null;
  startedAt: number | null;
  fallbackError: string | null;
  onUploadFixed: () => void;
}) {
  const [logsOpen, setLogsOpen] = useState(false);
  const steps = stepsOf(service, startedAt);
  const current = steps.find((step) => step.state === "active");

  return (
    <Card
      className={`flex min-h-0 flex-col p-6 ${service.status === "failed" ? "border-bad-line hover:border-bad-line" : ""}`}
      label={`${ROLE_NAMES[service.role]} deploy`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-medium">{ROLE_NAMES[service.role]}</h2>
          <p className="text-sm text-muted">
            {folder && <span className="font-mono">{folder} </span>}on{" "}
            {PLATFORM_NAMES[service.platform]}
          </p>
        </div>
        {service.status === "live" && (
          <Chip tone="ok">
            <LiveDot /> Live
          </Chip>
        )}
        {service.status === "failed" && (
          <Chip tone="bad">
            {service.platform === "vercel" ? "Build stopped" : "Stopped"}
          </Chip>
        )}
        {service.status === "running" && (
          <Chip>
            <Spinner size={12} /> Working
          </Chip>
        )}
      </div>

      <div
        className={`mt-4 min-h-0 flex-1 overflow-auto pr-1 ${wide ? "grid content-start gap-6 lg:grid-cols-[1fr_360px]" : "space-y-4"}`}
      >
        <ol
          aria-label={`${ROLE_NAMES[service.role]} steps`}
          className={wide ? "lg:order-2" : ""}
        >
          {steps.map((step) => (
            <StepRow
              key={step.stage}
              state={step.state}
              label={step.label}
              aside={step.aside}
            />
          ))}
        </ol>

        <div className="space-y-4">
          {wide && service.status === "running" && (
            <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center">
              <OrbitLoader size={260} />
              <p className="mt-8 text-lg font-medium" aria-live="polite">
                {current?.label ?? "Working"}
              </p>
              <p className="mt-1 text-sm text-muted">
                Step {steps.findIndex((step) => step.state === "active") + 1} of{" "}
                {steps.length} on {PLATFORM_NAMES[service.platform]}
              </p>
            </div>
          )}

          {service.status === "failed" && (
            <FailureBlock
              service={service}
              fallback={fallbackError}
              onUploadFixed={onUploadFixed}
              onShowLogs={() => setLogsOpen(true)}
            />
          )}

          {service.status === "live" && service.url && (
            <>
              <a
                href={service.url}
                target="_blank"
                rel="noreferrer noopener"
                className="flex items-center gap-3 rounded-row bg-text px-4 py-3.5 text-ink transition-colors hover:bg-plus"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-xs text-ink-muted">
                    Your {service.role === "frontend" ? "website" : "backend"}{" "}
                    is live at
                  </span>
                  <span className="block truncate font-mono text-[15px]">
                    {service.url.replace(/^https?:\/\//, "")}
                  </span>
                </span>
                <Icon name="arrowUpRight" />
              </a>
              {service.platform === "render" && (
                <p className="text-sm text-muted">
                  Free servers nap when nobody visits. The first visit after a
                  break can take about a minute.
                </p>
              )}
              {service.platform === "vercel" &&
                service.detail.includes("sign in") && (
                  <p className="text-sm text-warn-text">{service.detail}</p>
                )}
            </>
          )}
        </div>
      </div>

      <div className="mt-4 shrink-0">
        <TechLogs lines={service.logs} open={logsOpen} onToggle={setLogsOpen} />
      </div>
    </Card>
  );
}

type StepView = {
  stage: FriendlyStageName;
  state: StepState;
  label: string;
  aside?: string;
};

function stepsOf(service: ServiceDeploy, startedAt: number | null): StepView[] {
  const stages = stagesFor(service);
  const found = service.stage ? stages.indexOf(service.stage) : 0;
  const reached = found === -1 ? stages.indexOf("build") : found;
  // When each step finished: the moment the next one began, from the start.
  const finishedAt = (index: number) => {
    const next = stages[index + 1]
      ? service.stageTimes[stages[index + 1]]
      : undefined;
    return next && startedAt
      ? formatSeconds((next - startedAt) / 1000)
      : undefined;
  };

  return stages
    .filter((stage) => stage !== "live" || service.status !== "live")
    .map((stage, index) => {
      if (service.status === "live" || index < reached) {
        const label =
          stage === "install" && service.status === "live"
            ? LABELS.install.done
            : LABELS[stage].done;
        return { stage, state: "done", label, aside: finishedAt(index) };
      }
      if (index > reached)
        return { stage, state: "pending", label: LABELS[stage].doing };
      if (service.status === "failed")
        return {
          stage,
          state: "failed",
          label: `${LABELS[stage].doing} stopped here`,
        };
      return {
        stage,
        state: "active",
        label: service.message || LABELS[stage].doing,
      };
    });
}

function FailureBlock({
  service,
  fallback,
  onUploadFixed,
  onShowLogs,
}: {
  service: ServiceDeploy;
  fallback: string | null;
  onUploadFixed: () => void;
  onShowLogs: () => void;
}) {
  const diagnosis = service.diagnosis;
  const where = diagnosis?.file
    ? `${diagnosis.file}${diagnosis.line ? ` · line ${diagnosis.line}` : ""}`
    : null;
  const fixText =
    diagnosis?.codeFix?.after ?? diagnosis?.fixSteps.join("\n") ?? "";

  return (
    <div className="rounded-row border border-bad-line bg-surface-2 p-5">
      <div className="flex items-start justify-between gap-3">
        <p className="text-xl leading-snug font-medium">
          {diagnosis?.headline ?? "The deploy didn't finish"}
        </p>
        {diagnosis && (
          <Chip>
            {diagnosis.source === "rules+ai"
              ? "Explained by AI"
              : "Known problem"}
          </Chip>
        )}
      </div>
      <p className="mt-2 text-muted">
        {diagnosis?.whatHappened ?? fallback ?? service.detail}
      </p>
      {where && <p className="mt-3 font-mono text-xs text-muted">{where}</p>}

      {diagnosis?.codeFix ? (
        <div className="mt-3">
          <DiffBlock
            before={diagnosis.codeFix.before}
            after={diagnosis.codeFix.after}
          />
        </div>
      ) : (
        diagnosis?.errorLines &&
        diagnosis.errorLines.length > 0 && (
          <pre className="mt-3 overflow-auto rounded-code border border-line bg-bg p-3 font-mono text-xs whitespace-pre-wrap text-bad-text">
            {diagnosis.errorLines.slice(-4).join("\n")}
          </pre>
        )
      )}

      {diagnosis && diagnosis.fixSteps.length > 0 && (
        <ol className="mt-4 list-decimal space-y-1 pl-5 text-sm">
          {diagnosis.fixSteps.map((step, index) => (
            <li key={index}>{step}</li>
          ))}
        </ol>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-3">
        {MOCK_UI && diagnosis?.codeFix && (
          <Button
            look="primary"
            title="Preview only: applying a fix needs a server endpoint that isn't built yet."
          >
            Apply fix and redeploy <Icon name="arrow" size={15} />
          </Button>
        )}
        {fixText && (
          <CopyButton
            text={fixText}
            label="Copy the fix"
            className="h-10 px-4 text-sm"
          />
        )}
        <button
          type="button"
          onClick={onUploadFixed}
          className="cursor-pointer text-sm text-muted underline underline-offset-4 hover:text-text"
        >
          or upload a fixed zip
        </button>
        <button
          type="button"
          onClick={onShowLogs}
          className="cursor-pointer text-sm text-muted underline underline-offset-4 hover:text-text"
        >
          show technical logs
        </button>
      </div>
    </div>
  );
}
