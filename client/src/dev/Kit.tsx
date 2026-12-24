import type { LogLine, Plan } from "../../../shared/plan";
import { Button, Card, CardTitle, Chip, CodeBlock, Collapsible, CopyButton, DiffBlock, Eyebrow, OrbitLoader, ScoreRing, StepRow, Stepper, Tabs, TypingText } from "../components/ui";
import type { Analysis } from "../lib/analysis";
import type { DeploymentState, ServiceDeploy } from "../lib/deployment";
import { AnalyzingScreen } from "../screens/AnalyzingScreen";
import { DeployingScreen } from "../screens/DeployingScreen";
import { LiveScreen } from "../screens/LiveScreen";
import { ResultsScreen } from "../screens/ResultsScreen";
import { UploadScreen } from "../screens/UploadScreen";
import broken from "./fixtures/broken-localhost.json";
import fullstack from "./fixtures/fullstack-express.json";

// Development only (?kit=1). The plans are real analyzer output for two test
// projects; the deploy states are hand-written to show each look.

const SUMMARY = "A notes app. The React page lets people write notes, and a small Express server stores them and sends them back.";
const noop = () => {};
const connection = { connected: true, accountName: "Demo account" };

const analysis = (plan: Plan | null, extra: Partial<Analysis> = {}): Analysis => ({
  phase: "done",
  fileName: "fullstack-notes.zip",
  fileSize: 8800,
  startedAt: 0,
  finishedAt: 6200,
  steps: [],
  summary: SUMMARY,
  summaryDone: true,
  readiness: plan?.readiness ?? null,
  plan,
  error: null,
  ...extra,
});

const log = (text: string, level: LogLine["level"] = "info"): LogLine => ({ service: "backend", platform: "render", ts: "", text, level });
const t0 = Date.now() - 134_000;

const backendLive: ServiceDeploy = {
  role: "backend",
  platform: "render",
  status: "live",
  stage: "live",
  message: "Your app is live",
  detail: "Your backend now accepts requests from your website",
  waking: false,
  url: "https://notes-api-x7k2.onrender.com",
  logs: [log("==> Cloning from https://github.com/bot/ocd-notes"), log("added 2 packages in 3s"), log("==> Your service is live")],
  stageTimes: { code: t0, install: t0 + 4_000, build: t0 + 31_000, start: t0 + 40_000, live: t0 + 52_000 },
};

const frontendFailed: ServiceDeploy = {
  role: "frontend",
  platform: "vercel",
  status: "failed",
  stage: "build",
  message: "Building your website",
  detail: "The website didn't build",
  waking: false,
  logs: [log("vite v7.0.0 building for production..."), log('Could not resolve "./components/navbar" from "src/App.jsx"', "error")],
  stageTimes: { code: t0 + 60_000, build: t0 + 70_000 },
  diagnosis: {
    service: "frontend",
    headline: "A file name doesn't match its import",
    whatHappened: "Your code imports ./components/navbar, but the file is called Navbar.jsx. Windows ignores capital letters. Vercel's computers don't.",
    file: "src/App.jsx",
    line: 2,
    fixSteps: ["Change the import so its capital letters match the file name.", "Zip the project again and upload it."],
    codeFix: { file: "src/App.jsx", before: 'import Navbar from "./components/navbar";', after: 'import Navbar from "./components/Navbar";' },
    confidence: "high",
    source: "rules",
  },
};

const deploying = (services: ServiceDeploy[], phase: DeploymentState["phase"]): DeploymentState => ({
  phase,
  deploymentId: "kit",
  projectName: "fullstack-notes",
  startedAt: t0,
  finishedAt: phase === "running" ? null : t0 + 168_000,
  services,
  error: null,
});

const SCREENS: Record<string, () => React.ReactNode> = {
  upload: () => <UploadScreen error={null} onFile={noop} />,
  analyzing: () => (
    <AnalyzingScreen
      analysis={analysis(null, {
        phase: "streaming",
        summaryDone: false,
        summary: SUMMARY.slice(0, 90),
        steps: [
          { stage: "extract", status: "done" },
          { stage: "scan", status: "done", detail: "Found 9 files" },
          { stage: "detect", status: "done", detail: "Flask backend" },
          { stage: "readiness", status: "running" },
        ],
      })}
      onCancel={noop}
      onRetry={noop}
    />
  ),
  ready: () => <ResultsScreen plan={fullstack as Plan} analysis={analysis(fullstack as Plan)} connection={connection} onDeploy={noop} onReset={noop} />,
  broken: () => <ResultsScreen plan={broken as Plan} analysis={analysis(broken as Plan)} connection={connection} onDeploy={noop} onReset={noop} />,
  running: () => (
    <DeployingScreen
      deployment={deploying([{ ...backendLive, status: "running", stage: "install", message: "Installed 8 packages your project needs", url: undefined, stageTimes: { code: t0 } }], "running")}
      plan={fullstack as Plan}
      onUploadFixed={noop}
      onBack={noop}
    />
  ),
  failed: () => <DeployingScreen deployment={deploying([backendLive, frontendFailed], "failed")} plan={fullstack as Plan} onUploadFixed={noop} onBack={noop} />,
  live: () => (
    <LiveScreen
      deployment={deploying([backendLive, { ...backendLive, role: "frontend", platform: "vercel", url: "https://example.com" }], "live")}
      plan={fullstack as Plan}
      onDeployAnother={noop}
    />
  ),
};

export default function Kit() {
  const name = new URLSearchParams(window.location.search).get("kit") ?? "1";
  const screen = SCREENS[name];
  if (screen) return <div className="flex min-h-full flex-col fit:h-full fit:overflow-hidden">{screen()}</div>;

  return (
    <main className="mx-auto max-w-[1100px] space-y-6 p-8">
      <h1 className="text-3xl font-medium">Component kit</h1>
      <p className="text-muted">
        Screens:{" "}
        {Object.keys(SCREENS).map((key) => (
          <a key={key} href={`?kit=${key}`} className="mr-3 font-mono text-accent underline">{key}</a>
        ))}
      </p>
      <Card className="flex flex-wrap items-center gap-3 p-6">
        <Button look="primary">Primary</Button>
        <Button>Ghost</Button>
        <Button look="inverse">Inverse</Button>
        <Button look="primary" disabled>Disabled</Button>
        <Chip tone="ok">ok</Chip>
        <Chip tone="warn">warn</Chip>
        <Chip tone="bad">bad</Chip>
        <Chip>neutral</Chip>
        <CopyButton text="copied text" />
      </Card>
      <Card className="p-6"><Stepper current={2} /></Card>
      <div className="grid gap-6 md:grid-cols-2">
        <Card inverse className="flex items-center gap-5 p-6">
          <ScoreRing score={95} />
          <ScoreRing score={40} strokeClass="stroke-bad-ring" />
        </Card>
        <Card className="p-3">
          <ol>
            <StepRow state="done" label="Done step" aside="9 files" />
            <StepRow state="active" label="Active step" aside="7 / 12" />
            <StepRow state="failed" label="Failed step" />
            <StepRow state="pending" label="Pending step" />
          </ol>
        </Card>
      </div>
      <Card className="space-y-4 p-6">
        <CardTitle aside="mono aside">Card title</CardTitle>
        <Eyebrow>Eyebrow label</Eyebrow>
        <TypingText text="Text that is still arriving" typing className="text-lg" />
        <DiffBlock before={'const API = "http://localhost:5000";'} after="const API = import.meta.env.VITE_API_URL;" />
        <CodeBlock lines={[{ text: "npm install", prompt: true }, { text: "npm start", prompt: true }]} copy />
        <Collapsible header="A collapsible row">Hidden content</Collapsible>
      </Card>
      <Card className="h-56 overflow-hidden">
        <Tabs tabs={[{ id: "a", label: "First", content: "First panel" }, { id: "b", label: "Second", content: "Second panel" }]} aside="aside text" />
      </Card>
      <div className="flex justify-center"><OrbitLoader /></div>
    </main>
  );
}
