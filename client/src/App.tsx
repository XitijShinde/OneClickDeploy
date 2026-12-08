import { useEffect } from "react";
import { ActionBar } from "./components/ActionBar";
import { DeployView } from "./components/DeployView";
import { DetailSections } from "./components/DetailSections";
import { HostingCard } from "./components/HostingCard";
import { ReadinessCard } from "./components/ReadinessCard";
import { StepList } from "./components/StepList";
import { SummaryCard } from "./components/SummaryCard";
import { UploadView } from "./components/UploadView";
import { VercelStatus } from "./components/VercelStatus";
import { PrimaryButton, SecondaryButton } from "./components/shared";
import { useAnalysis } from "./lib/analysis";
import { deploymentIdFromUrl, useDeployment } from "./lib/deployment";
import { useVercel } from "./lib/vercel";

export default function App() {
  const { analysis, run, retry, reset, projectId } = useAnalysis();
  const { deployment, start, resume, reset: resetDeploy } = useDeployment(projectId);
  const { connection, disconnect } = useVercel();
  const { phase, plan, readiness, steps, summary, fileName } = analysis;
  const working = phase === "uploading" || phase === "streaming";
  const deploying = deployment.phase !== "idle";
  // After a refresh there is no analysis in memory, only the deployment id in
  // the address bar. The deploy screen is then shown on its own.
  const deployOnly = deploying && phase === "idle";

  useEffect(() => {
    const saved = deploymentIdFromUrl();
    if (saved) void resume(saved);
  }, [resume]);

  const startOver = () => {
    resetDeploy();
    reset();
  };

  return (
    <div className="mx-auto min-h-screen max-w-4xl px-4 py-6 sm:px-8 sm:py-10">
      <header className="mb-10 flex flex-wrap items-center justify-between gap-4 sm:mb-14">
        <span className="font-display text-lg font-bold">One-Click Deploy</span>
        <VercelStatus connection={connection} onDisconnect={disconnect} />
      </header>

      <main>
        {phase === "idle" && !deployOnly && <UploadView error={analysis.error} onFile={run} />}

        {deployOnly && <DeployView deployment={deployment} onUploadFixed={startOver} onBack={startOver} />}

        {phase === "error" && (
          <div role="alert">
            <h1 className="font-display text-4xl font-extrabold tracking-tight sm:text-5xl">
              That didn't finish
            </h1>
            <p className="mt-4 max-w-2xl text-lg text-muted">{analysis.error}</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <PrimaryButton onClick={retry}>Try again</PrimaryButton>
              <SecondaryButton onClick={startOver}>Upload a different zip</SecondaryButton>
            </div>
          </div>
        )}

        {(working || phase === "done") && (
          <article>
            <p className="mb-3 text-muted">{fileName}</p>
            <h1 className="font-display text-4xl leading-[1.05] font-extrabold tracking-tight sm:text-6xl">
              {plan?.projectName ?? (phase === "uploading" ? "Uploading your zip" : "Analyzing your project")}
            </h1>

            {working && <div className="route-line is-moving mt-6 h-1 w-full" aria-hidden="true" />}

            <StepList steps={steps} />

            <SummaryCard text={summary} streaming={working} />
            {readiness && <ReadinessCard readiness={readiness} />}
            {plan && <HostingCard plan={plan} />}

            {/* Once Deploy is clicked, the progress screen takes the buttons' place. */}
            {deploying ? (
              <DeployView deployment={deployment} onUploadFixed={startOver} onBack={resetDeploy} />
            ) : (
              plan && <ActionBar plan={plan} vercelConnected={connection.connected} onDeploy={start} onReset={startOver} />
            )}

            {plan && <DetailSections plan={plan} />}
          </article>
        )}
      </main>
    </div>
  );
}
