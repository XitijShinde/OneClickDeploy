import { useState } from "react";
import type { Finding, Plan, Service } from "../../../shared/plan";
import { TopBar } from "../components/TopBar";
import { VercelStatus } from "../components/VercelStatus";
import {
  Button,
  Card,
  CardTitle,
  Chip,
  CodeBlock,
  Collapsible,

  DiffBlock,
  Icon,
  ScoreRing,
  Tabs,
  type Tab,
} from "../components/ui";
import type { Analysis } from "../lib/analysis";
import { CHECK_NAMES, checkSummary } from "../lib/checks";
import {
  PLATFORM_NAMES,
  ROLE_NAMES,
  analyzedFiles,
  automaticSettings,
  badgeFor,
  blockersOf,
  countLine,
  deployPlanOf,
  downloadRenderYaml,
  estimateMinutes,
  firstSentence,
  fixedSettings,
  folderOf,
  inDeployOrder,
  databaseHint,
  isDatabaseSetting,
  isPublicSetting,
  missingRequired,
  settingsToAsk,
  warningsOf,
} from "../lib/plan";
import { canDeployTo, hasDeployableFrontend } from "../lib/platforms";
import type { VercelConnection } from "../lib/vercel";
import { SiteNameField } from "../components/SiteNameField";
import { useSiteName } from "../lib/siteName";
import { PreviousProjectBanner } from "../components/PreviousProjectBanner";
import type { PreviousProject, UpdateChoice } from "../lib/previousProject";

type Props = {
  plan: Plan;
  analysis: Analysis;
  connection: VercelConnection;
  vercelLoading?: boolean;
  vercelConnecting?: boolean;
  vercelError?: string | null;
  onConnectVercel?: () => void;
  onDisconnectVercel?: () => void;
  onSaveVercelToken?: (token: string) => Promise<string | null>;
  resumedAfterLogin?: boolean;
  previous?: PreviousProject | null; // An earlier version the user already deployed.
  checkingPrevious?: boolean;
  updateChoice?: UpdateChoice;
  onChooseUpdate?: (choice: UpdateChoice) => void;
  projectId?: string | null;
  userId?: string | null;
  getAccessToken?: () => Promise<string | null>;
  starting?: boolean; // Deploy was clicked and the server is checking it.
  deployError?: string | null; // Why the server refused to start.
  onDeploy: (env: Record<string, string>, siteName?: string) => void;
  onReset: () => void;
};

// Applying fixes needs a server endpoint that doesn't exist yet, so the button
// is only a preview behind VITE_MOCK_UI=true.
const MOCK_UI = import.meta.env.VITE_MOCK_UI === "true";
const NO_TOKEN = async () => null;

// One screen, two looks: the same plan picks the "ready" or "needs fixes"
// layout from readiness.verdict.
export function ResultsScreen({
  plan,
  analysis,
  connection,
  vercelLoading = false,
  vercelConnecting = false,
  vercelError = null,
  onConnectVercel,
  onDisconnectVercel = () => {},
  onSaveVercelToken,
  resumedAfterLogin = false,
  previous = null,
  checkingPrevious = false,
  updateChoice = null,
  onChooseUpdate = () => {},
  projectId = null,
  userId = null,
  getAccessToken = NO_TOKEN,
  starting = false,
  deployError = null,
  onDeploy,
  onReset,
}: Props) {
  const [values, setValues] = useState<Record<string, string>>({});
  const findings = plan.readiness?.findings ?? [];
  const notReady = plan.readiness?.verdict === "not_ready" || !plan.supported;
  const updating = previous !== null && updateChoice === "update";
  // An update keeps saved settings, so blanks are fine; the server checks them.
  const deploy = deployPlanOf(plan, connection.connected, updating ? [] : missingRequired(plan, values));
  const mustChoose = previous !== null && updateChoice === null;
  const asked = settingsToAsk(plan);
  const site = useSiteName(plan, projectId, userId, connection.connected, getAccessToken);
  const picksName = !notReady && !updating && !mustChoose && !checkingPrevious; // An update keeps its links.
  const nameBlocks = picksName && site.blocksDeploy;

  // The one answer the button and the badge both use.
  const waitingFor =
    deploy.reason ?? (mustChoose ? "Choose whether to update your existing project first." : nameBlocks ? "Pick a free site name first." : checkingPrevious ? "Checking your earlier projects." : undefined);
  const canDeploy = !waitingFor;

  const startDeploy = () => {
    if (!canDeploy || starting) return;
    const filled = asked.map((name) => [name, values[name] ?? ""] as const).filter(([, value]) => value.trim() !== "");
    onDeploy(Object.fromEntries(filled), picksName ? site.name : undefined);
  };

  const files = analyzedFiles(plan);
  const seconds = analysis.startedAt && analysis.finishedAt ? ((analysis.finishedAt - analysis.startedAt) / 1000).toFixed(1) : null;
  const meta = [files !== null ? `${files} files` : null, plan.analysis.cached ? "saved analysis" : seconds ? `analyzed in ${seconds} s` : null]
    .filter(Boolean)
    .join(" · ");

  const needsVercelSignIn = !connection.connected && hasDeployableFrontend(plan);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TopBar
        step={1}
        title={plan.projectName}
        meta={meta}
        actions={
          <>
            {hasDeployableFrontend(plan) && (connection.connected || notReady) && (
              <VercelStatus
                connection={connection}
                loading={vercelLoading}
                connecting={vercelConnecting}
                onConnect={onConnectVercel}
                onDisconnect={onDisconnectVercel}
                onSaveToken={onSaveVercelToken}
                showSetupHint
              />
            )}
            <Button onClick={onReset}>Analyze another</Button>
            <Button look="primary" onClick={startDeploy} disabled={!canDeploy || starting} title={waitingFor}>
              {starting ? "Starting…" : updating ? "Update project" : deploy.label} <Icon name="arrow" size={15} />
            </Button>
          </>
        }
      />

      <main className="mx-auto flex w-full max-w-[1320px] min-h-0 flex-1 flex-col gap-4 px-8 pb-8">
        {deployError && (
          <p role="alert" className="rounded-row border border-bad-line bg-bad-bg px-4 py-2.5 text-sm text-bad-text">
            The deploy didn't start. {deployError}
          </p>
        )}
        {resumedAfterLogin && (
          <p
            role="status"
            className="rounded-row border border-line-strong bg-surface-2 px-4 py-2.5 text-sm text-text"
          >
            {asked.length > 0
              ? "Please re-enter any environment variable values in the Env variables tab before clicking Deploy — we don't store them across redirects."
              : connection.connected
                ? "Vercel is connected. Review your project details and click Deploy when you're ready."
                : "You're signed in. Review your project details and click Deploy when you're ready."}
          </p>
        )}
        {previous && !notReady && <PreviousProjectBanner previous={previous} choice={updateChoice} onChoose={onChooseUpdate} />}
        {picksName && <SiteNameField site={site} />}
        {vercelError && (
          <p
            role="alert"
            className="rounded-row border border-bad-line bg-bad-bg px-4 py-2.5 text-sm text-bad-text"
          >
            {vercelError}
          </p>
        )}
        {!notReady && needsVercelSignIn && (
          <div
            role="note"
            className="flex flex-wrap items-center justify-between gap-3 rounded-row border border-warn-line bg-warn-bg px-4 py-2.5 text-sm text-warn-text"
          >
            <span>
              {connection.error ??
                deploy.reason ??
                "Connect your Vercel account to deploy the website alongside your backend."}
            </span>
            <VercelStatus
              connection={connection}
              loading={vercelLoading}
              connecting={vercelConnecting}
              onConnect={onConnectVercel}
              onDisconnect={onDisconnectVercel}
              onSaveToken={onSaveVercelToken}
              showSetupHint
            />
          </div>
        )}
        {deploy.reason && !mustChoose && !notReady && !needsVercelSignIn && (
          <p role="note" className="text-sm text-warn-text">{deploy.reason}</p>
        )}
        {notReady ? (
          <NeedsFixes plan={plan} findings={findings} />
        ) : (
          <>
            <div className="grid shrink-0 gap-4 lg:grid-cols-3">
              <VerdictCard plan={plan} summary={analysis.summary} badge={badgeFor(plan, canDeploy)} />
              <WhereCard plan={plan} />
              <ChecksCard plan={plan} findings={findings} />
            </div>
            <Card className="flex min-h-[220px] flex-1 flex-col overflow-hidden">
              <DetailTabs plan={plan} asked={asked} values={values} onChange={setValues} aside={`About ${estimateMinutes(deploy)} min · free plans`} />
            </Card>
          </>
        )}
      </main>
    </div>
  );
}

// --- Ready -----------------------------------------------------------------

function VerdictCard({ plan, summary, badge }: { plan: Plan; summary: string; badge: string }) {
  const readiness = plan.readiness;
  const score = readiness?.score ?? 100;
  const stack = (plan.explanation?.stack ?? []).flatMap((group) => group.items).slice(0, 5);

  return (
    <Card inverse className="flex flex-col p-6">
      <div className="flex items-center gap-5">
        <ScoreRing score={score} />
        <div>
          <Chip tone="ink">{badge}</Chip>
          <p className="mt-2 text-sm text-ink-muted">{readiness ? countLine(readiness.findings) : "No checks ran"}</p>
          {plan.aiProfile && <p className="mt-1 text-sm font-medium text-ink">{plan.aiProfile.label}</p>}
        </div>
      </div>
      <p className="mt-5 line-clamp-4 text-[21px] leading-snug font-medium tracking-tight">
        {firstSentence(summary || plan.explanation?.plainSummary || plan.summary)}
      </p>
      {stack.length > 0 && (
        <ul className="mt-auto flex flex-wrap gap-2 pt-5" aria-label="Built with">
          {stack.map((item) => (
            <li key={item} className="rounded-full bg-ink-line px-2.5 py-1 font-mono text-xs">
              {item.length > 22 ? `${item.slice(0, 21)}…` : item}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function reasonFor(plan: Plan, service: Service): string {
  const backend = plan.services.some((item) => item.role === "backend");
  if (service.role === "frontend" && backend && service.apiUrlEnvVar) return `Gets the backend link as ${service.apiUrlEnvVar}`;
  const given = plan.explanation?.hostingReasons?.find((item) => item.role === service.role && item.platform === service.platform);
  if (given) return given.reason;
  return service.role === "backend" ? "Keeps running to answer requests" : "Builds once, then serves the finished files";
}

function WhereCard({ plan }: { plan: Plan }) {
  const parts = inDeployOrder(plan.services.filter((service) => service.role !== "database"));
  const database = plan.services.find((service) => service.role === "database");

  return (
    <Card className="flex flex-col p-6">
      <CardTitle aside={<>deploy order ↓</>}>Where each part goes</CardTitle>
      <ol className="mt-4 space-y-0">
        {parts.map((service, index) => (
          <li key={`${service.role}-${service.rootDirectory}`}>
            {index > 0 && <span aria-hidden="true" className="ml-[27px] block h-3 border-l border-dashed border-line-strong" />}
            <div className="flex items-center gap-3 rounded-row border border-line bg-surface-2 px-4 py-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-text font-mono text-xs text-ink">{index + 1}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate">
                  {ROLE_NAMES[service.role]} <span className="text-dim">·</span> <span className="font-mono text-sm text-muted">{folderOf(service)}</span>
                </p>
                <p className="line-clamp-2 text-sm text-muted">{reasonFor(plan, service)}</p>
              </div>
              <Chip tone={canDeployTo(plan, service.platform) ? "neutral" : "warn"}>
                {PLATFORM_NAMES[service.platform]}
                {!canDeployTo(plan, service.platform) && " · switched off"}
              </Chip>
            </div>
          </li>
        ))}
      </ol>
      <div className="mt-3 flex items-center gap-3 rounded-row border border-line px-4 py-3 text-sm text-muted">
        <Icon name="database" className="text-dim" />
        {database ? (
          <span className="flex-1">
            A {plan.databaseType === "postgres" ? "Postgres" : ""} database. Neon isn't automatic yet, so add <span className="font-mono">DATABASE_URL</span> in Env variables.
          </span>
        ) : plan.databaseType === "mongodb" || plan.databaseType === "mysql" ? (
          <span className="flex-1">
            Uses {plan.databaseType === "mongodb" ? "MongoDB" : "MySQL"}. We don't create it, so add its address in Env variables.
          </span>
        ) : (
          <span>{plan.databaseType === "sqlite" ? "SQLite keeps its data in a file, nothing to create" : "No database found, nothing to create"}</span>
        )}
      </div>
    </Card>
  );
}

function ChecksCard({ plan, findings }: { plan: Plan; findings: Finding[] }) {
  const warnings = warningsOf(findings);
  const { passed, total } = checkSummary(plan.readiness);
  const shownPassed = passed.slice(0, warnings.length > 0 ? 4 : 6);

  return (
    <Card className="flex flex-col p-6">
      <CardTitle aside={`${passed.length} / ${total} passed`}>Deploy checks</CardTitle>
      {warnings[0] && (
        <div className="mt-4 rounded-row border border-warn-line bg-warn-bg p-4">
          <div className="flex items-start justify-between gap-3">
            <p className="font-medium text-warn-text">{warnings[0].title}</p>
            <Chip tone="warn">warning</Chip>
          </div>
          <p className="mt-1 line-clamp-2 text-sm text-warn-text/80">{warnings[0].plainExplanation ?? warnings[0].fix}</p>
          {warnings.length > 1 && <p className="mt-2 text-xs text-warn-text">+ {warnings.length - 1} more in How we worked it out</p>}
        </div>
      )}
      <ul className="mt-4 space-y-2">
        {shownPassed.map((id) => (
          <li key={id} className="flex items-center gap-2.5 text-sm">
            <Icon name="check" size={14} className="text-accent" />
            {CHECK_NAMES[id]}
          </li>
        ))}
        {passed.length > shownPassed.length && (
          <li className="flex items-center gap-2.5 text-sm text-muted">
            <Icon name="plus" size={14} className="text-dim" />
            {passed.length - shownPassed.length} more passed
          </li>
        )}
      </ul>
    </Card>
  );
}

// --- The tabs under the three cards ------------------------------------------

function DetailTabs({
  plan,
  asked,
  values,
  onChange,
  aside,
}: {
  plan: Plan;
  asked: string[];
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  aside: string;
}) {
  const auto = automaticSettings(plan);
  const required = plan.mustSetEnvVars ?? [];
  const dbHint = databaseHint(plan);
  const generated = plan.generatedEnvVars ?? [];
  const fixed = fixedSettings(plan);
  const hasWebsite = plan.services.some((service) => service.role === "frontend");
  const hasBackend = plan.services.some((service) => service.role === "backend");
  const explanation = plan.explanation;
  const deployable = inDeployOrder(plan.services.filter((service) => service.role !== "database"));

  const tabs: Tab[] = [
    {
      id: "commands",
      label: "Commands",
      content: (
        <div className="grid gap-4 md:grid-cols-2">
          {deployable.map((service) => (
            <div key={`${service.role}-${service.rootDirectory}`}>
              <p className="mb-2 text-sm text-muted">
                {ROLE_NAMES[service.role]} · {PLATFORM_NAMES[service.platform]}
              </p>
              <CodeBlock
                lines={[
                  service.installCommand && { text: service.installCommand, prompt: true },
                  service.buildCommand && { text: `${service.buildCommand}${service.outputDirectory ? ` → ${service.outputDirectory}/` : ""}`, prompt: true },
                  service.startCommand && { text: service.startCommand, prompt: true },
                ].filter((line): line is { text: string; prompt: boolean } => Boolean(line))}
              />
            </div>
          ))}
          {plan.renderYaml && (
            <div className="flex flex-wrap items-center gap-3 md:col-span-2">
              <Button onClick={() => downloadRenderYaml(plan)}>Download render.yaml</Button>
              <span className="text-sm text-muted">A Render Blueprint for your backend, so you can deploy it again yourself. Secrets are left out.</span>
            </div>
          )}
        </div>
      ),
    },
    {
      id: "why",
      label: "Why these hosts",
      content: (
        <div className="grid max-w-4xl gap-6 md:grid-cols-2">
          <ul className="space-y-2">
            {plan.recommendation.reasons.map((reason) => (
              <li key={reason} className="flex gap-2.5">
                <Icon name="check" size={14} className="mt-1 text-accent" />
                {reason}
              </li>
            ))}
          </ul>
          {plan.recommendation.alternatives.length > 0 && (
            <dl className="space-y-3">
              {plan.recommendation.alternatives.map((option) => (
                <div key={option.platform}>
                  <dt className="text-sm text-muted">Also possible: {PLATFORM_NAMES[option.platform]}</dt>
                  <dd>{option.why}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      ),
    },
    {
      id: "how",
      label: "How we worked it out",
      content: (
        <div className="max-w-4xl space-y-5">
          <ol className="space-y-4">
            {(explanation?.reasoning ?? []).map((step, index) => (
              <li key={step.title} className="grid grid-cols-[2rem_1fr] gap-2">
                <span className="font-mono text-accent">{String(index + 1).padStart(2, "0")}</span>
                <div>
                  <p className="font-medium">{step.title}</p>
                  <p className="text-muted">{step.detail}</p>
                  {step.files.length > 0 && <p className="mt-1 font-mono text-xs text-dim">{step.files.join(" · ")}</p>}
                </div>
              </li>
            ))}
          </ol>
          {[...(explanation?.risks ?? []), ...plan.warnings].length > 0 && (
            <ul className="space-y-2">
              {[...(explanation?.risks ?? []), ...plan.warnings].map((line) => (
                <li key={line} className="rounded-row border border-warn-line bg-warn-bg px-4 py-2 text-sm text-warn-text">{line}</li>
              ))}
            </ul>
          )}
        </div>
      ),
    },
    {
      id: "env",
      label: (
        <>
          Env variables{auto.length + generated.length + fixed.length > 0 && <> · {auto.length + generated.length + fixed.length} <span className="text-accent">auto</span></>}
        </>
      ),
      content: (
        <div className="max-w-3xl space-y-4">
          {asked.length === 0 && auto.length === 0 && generated.length === 0 && fixed.length === 0 && <p className="text-muted">This project doesn't need any settings.</p>}
          {asked.length > 0 && (
            <fieldset className="space-y-3">
              <legend className="mb-1 text-sm text-muted">
                Your code reads these. Type a value to set it on the host, or leave it blank. Values are never shown again.
              </legend>
              {asked.map((name) => (
                <label key={name} className="grid items-center gap-2 sm:grid-cols-[14rem_1fr]">
                  <span className="flex flex-col gap-1">
                    <span className="font-mono text-sm">{name}</span>
                    <span className="flex flex-wrap gap-1.5">
                      {required.includes(name) && <Chip tone="warn">required</Chip>}
                      {hasWebsite && isPublicSetting(name) ? (
                        <Chip tone="warn">public · built into the website</Chip>
                      ) : hasBackend && !isPublicSetting(name) ? (
                        <Chip>kept on the server</Chip>
                      ) : null}
                    </span>
                    {required.includes(name) && isDatabaseSetting(name) && dbHint && (
                      <span className="text-xs text-muted">{dbHint}</span>
                    )}
                  </span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={values[name] ?? ""}
                    onChange={(event) => onChange({ ...values, [name]: event.target.value })}
                    className="h-10 rounded-row border border-line bg-surface-2 px-3 font-mono text-sm focus:border-line-strong"
                  />
                </label>
              ))}
            </fieldset>
          )}
          {(generated.length > 0 || fixed.length > 0) && (
            <ul className="space-y-2">
              {generated.map((name) => (
                <li key={name} className="flex items-center gap-3 text-sm">
                  <span className="font-mono">{name}</span>
                  <Chip tone="ok">auto</Chip>
                  <span className="text-muted">A random secret, made fresh for this deploy.</span>
                </li>
              ))}
              {fixed.map(({ key, value }) => (
                <li key={key} className="flex items-center gap-3 text-sm">
                  <span className="font-mono">{key}</span>
                  <Chip tone="ok">auto</Chip>
                  <span className="text-muted">
                    Set to <span className="font-mono">{value}</span> for you.
                  </span>
                </li>
              ))}
            </ul>
          )}
          {auto.length > 0 && (
            <ul className="space-y-2">
              {auto.map((name) => (
                <li key={name} className="flex items-center gap-3 text-sm">
                  <span className="font-mono">{name}</span>
                  <Chip tone="ok">auto</Chip>
                  <span className="text-muted">We set this during the deploy.</span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-dim">PORT and the host's own settings are set by Render and Vercel, so you never need to.</p>
        </div>
      ),
    },
    {
      id: "files",
      label: "Files",
      content: (
        <dl className="grid gap-x-8 gap-y-2 md:grid-cols-2">
          {[...(explanation?.folders ?? []), ...(explanation?.files ?? [])].map((item) => (
            <div key={item.path} className="grid grid-cols-[12rem_1fr] gap-3 border-b border-line py-2 text-sm">
              <dt className="truncate font-mono">{item.path}</dt>
              <dd className="text-muted">{item.purpose}</dd>
            </div>
          ))}
        </dl>
      ),
    },
  ];

  return <Tabs tabs={tabs} aside={aside} className="flex-1" />;
}

// --- Needs fixes -------------------------------------------------------------

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const inWords = (count: number) => WORDS[count] ?? String(count);

function NeedsFixes({ plan, findings }: { plan: Plan; findings: Finding[] }) {
  const blockers = blockersOf(findings);
  const warnings = warningsOf(findings);
  const passed = checkSummary(plan.readiness).passed.length;
  const [open, setOpen] = useState(0);
  const allAuto = blockers.length > 0 && blockers.every((finding) => finding.autoFixable);
  const allFixes = blockers.map((finding, index) => `${index + 1}. ${finding.title}${finding.file ? ` (${where(finding)})` : ""}\n   ${finding.fix}${finding.checkId === "frontend-api-url" && finding.evidence ? `\n${finding.evidence}` : ""}${finding.suggestedFile ? `\n\n${finding.suggestedFile.path}:\n${finding.suggestedFile.content.trimEnd()}` : ""}`).join("\n\n");
  const [mockNote, setMockNote] = useState(false);

  return (
    <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[400px_1fr]">
      <Card inverse className="flex flex-col p-6">
        <div className="flex items-center gap-5">
          <ScoreRing score={plan.readiness?.score ?? 0} strokeClass="stroke-bad-ring" />
          <div>
            <span className="inline-flex h-6 items-center rounded-full bg-ink px-2.5 text-xs font-medium text-bad-text">Not ready yet</span>
            <p className="mt-2 text-sm text-ink-muted">{countLine(findings)}</p>
          </div>
        </div>
        <p className="mt-6 text-[22px] leading-snug font-medium tracking-tight">
          It works on your laptop, but {inWords(blockers.length)} {blockers.length === 1 ? "thing" : "things"} would break it the moment it goes live.
        </p>
        <p className="mt-3 text-sm text-ink-muted">
          Each one comes with the fix written out, so you don't have to guess. Deploy unlocks once they're fixed.
        </p>

        <div className="mt-auto pt-6">
          {MOCK_UI && allAuto ? (
            <>
              <Button look="inverse" size="lg" className="w-full" onClick={() => setMockNote(true)}>
                Apply all {blockers.length} fixes and re-check <Icon name="arrow" size={15} />
              </Button>
              <p className="mt-2 text-center text-xs text-ink-muted">
                {mockNote ? "Preview only: applying fixes needs a server endpoint that isn't built yet." : "Gives you a fixed zip, then re-checks it for you"}
              </p>
            </>
          ) : (
            <>
              <CopyAllButton text={allFixes} count={blockers.length} />
              <p className="mt-2 text-center text-xs text-ink-muted">Make the changes, zip the project again and upload it</p>
            </>
          )}
        </div>
      </Card>

      <Card className="flex min-h-0 flex-col p-5">
        <CardTitle aside="tap a row to see the change">Fix these first</CardTitle>
        <div className="mt-4 min-h-0 flex-1 space-y-2.5 overflow-auto pr-1">
          {blockers.map((finding, index) => (
            <Collapsible
              key={`${finding.checkId}-${finding.file ?? ""}-${finding.line ?? index}`}
              open={open === index}
              onToggle={(isOpen) => setOpen(isOpen ? index : -1)}
              className="rounded-row border border-line bg-surface-2 p-4"
              header={
                <span className="flex items-center gap-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-bad-bg font-mono text-xs text-bad-text">{index + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{finding.title}</span>
                    {finding.file && <span className="block font-mono text-xs text-muted">{where(finding)}</span>}
                  </span>
                  {finding.autoFixable && <Chip tone="ok">Auto-fix ready</Chip>}
                </span>
              }
            >
              <div className="mt-3 space-y-3 pl-9">
                {finding.plainExplanation && <p className="text-sm text-muted">{finding.plainExplanation}</p>}
                {/* Adapted: a finding has the offending line (evidence) and the fix as prose, not a before/after pair. */}
                <DiffBlock before={finding.evidence} note={`Fix: ${finding.fix}`} />
                {finding.suggestedFile && (
                  <div>
                    <p className="mb-2 text-sm text-muted">
                      Suggested <span className="font-mono">{finding.suggestedFile.path}</span>
                    </p>
                    <CodeBlock lines={finding.suggestedFile.content.trimEnd().split("\n").map((text) => ({ text }))} copy />
                  </div>
                )}
              </div>
            </Collapsible>
          ))}

          {warnings.length > 0 && (
            <Collapsible
              className="rounded-row border border-line p-4"
              header={<span className="text-sm text-muted">{warnings.length} warning{warnings.length === 1 ? "" : "s"} · safe to deploy with these</span>}
            >
              <ul className="mt-3 space-y-2">
                {warnings.map((finding, index) => (
                  <li key={`${finding.checkId}-${index}`} className="rounded-row border border-warn-line bg-warn-bg px-4 py-3 text-sm">
                    <p className="font-medium text-warn-text">{finding.title}</p>
                    <p className="text-warn-text/80">{finding.plainExplanation ?? finding.fix}</p>
                  </li>
                ))}
              </ul>
            </Collapsible>
          )}

          <p className="flex items-center gap-2.5 px-1 pt-1 text-sm text-muted">
            <Icon name="check" size={14} className="text-accent" />
            {passed} other check{passed === 1 ? "" : "s"} passed
          </p>
        </div>
      </Card>
    </div>
  );
}

const where = (finding: Finding) => `${finding.file}${finding.line ? ` · line ${finding.line}` : ""}`;

function CopyAllButton({ text, count }: { text: string; count: number }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // The fixes are still listed on the right.
    }
  };
  return (
    <Button look="inverse" size="lg" className="w-full" onClick={copy}>
      <span aria-live="polite">{copied ? "Copied" : count === 1 ? "Copy the fix" : `Copy all ${count} fixes`}</span>
      <Icon name="copy" size={15} />
    </Button>
  );
}

