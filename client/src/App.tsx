import { lazy, Suspense, useEffect, useRef } from "react";
import { HomeContext } from "./components/TopBar";
import { savedProjectId, useAnalysis } from "./lib/analysis";
import { deploymentIdFromUrl, useDeployment } from "./lib/deployment";
import { screenOf } from "./lib/screen";
import { useVercel } from "./lib/vercel";
import { AnalyzingScreen } from "./screens/AnalyzingScreen";
import { DeployingScreen } from "./screens/DeployingScreen";
import { LiveScreen } from "./screens/LiveScreen";
import { ResultsScreen } from "./screens/ResultsScreen";
import { UploadScreen } from "./screens/UploadScreen";

// The component kit and screen previews, for development only. In a build
// import.meta.env.DEV is false, so this import is dropped entirely.
const Kit = import.meta.env.DEV ? lazy(() => import("./dev/Kit")) : null;
const showKit =
  Kit !== null && new URLSearchParams(window.location.search).has("kit");

export default function App() {
  const { analysis, run, resume: resumeAnalysis, retry, reset, projectId } = useAnalysis();
  const {
    deployment,
    start,
    resume,
    reset: resetDeploy,
  } = useDeployment(projectId);
  const { connection, disconnect, savePastedToken } = useVercel();
  const screen = screenOf(analysis, deployment);

  useEffect(() => {
    const saved = deploymentIdFromUrl();
    if (saved) {
      void resume(saved);
      return;
    }
    const pendingProject = savedProjectId();
    if (pendingProject) resumeAnalysis(pendingProject);
  }, [resume, resumeAnalysis]);

  const startOver = () => {
    resetDeploy();
    reset();
  };

  // The browser's Back button: each screen you reach by clicking gets a
  // history entry, so Back goes one screen back instead of leaving the site.
  const goingBack = useRef(false);
  const back = useRef(() => {});
  back.current = () => {
    if (screen === "upload") return;
    // A deploy in progress keeps running on the server, so stay and watch it.
    if (deployment.phase === "starting" || deployment.phase === "running") {
      window.history.pushState(null, "", window.location.href);
      return;
    }
    goingBack.current = true;
    if ((screen === "deploying" || screen === "live") && analysis.plan)
      resetDeploy();
    else startOver();
  };
  useEffect(() => {
    if (goingBack.current) {
      goingBack.current = false;
      return;
    }
    if (screen === "results" || screen === "deploying")
      window.history.pushState(null, "", window.location.href);
  }, [screen]);
  useEffect(() => {
    const onPop = () => back.current();
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  if (showKit && Kit) {
    return (
      <Suspense fallback={null}>
        <Kit />
      </Suspense>
    );
  }

  return (
    <HomeContext.Provider value={screen === "upload" ? null : startOver}>
      <div className="flex min-h-full flex-col fit:h-full fit:overflow-hidden">
        <div
          key={screen}
          className="flex min-h-0 flex-1 animate-screen flex-col"
        >
          {screen === "upload" && (
            <UploadScreen
              error={analysis.error}
              connection={connection}
              onDisconnect={disconnect}
              onSaveToken={savePastedToken}
              onOpenDeployment={resume}
              onFile={run}
            />
          )}
          {screen === "analyzing" && (
            <AnalyzingScreen
              analysis={analysis}
              onCancel={startOver}
              onRetry={retry}
            />
          )}
          {screen === "results" && analysis.plan && (
            <ResultsScreen
              plan={analysis.plan}
              analysis={analysis}
              connection={connection}
              onDisconnect={disconnect}
              onSaveToken={savePastedToken}
              onDeploy={start}
              onReset={startOver}
            />
          )}
          {screen === "deploying" && (
            <DeployingScreen
              deployment={deployment}
              plan={analysis.plan}
              onUploadFixed={startOver}
              onBack={analysis.plan ? resetDeploy : null}
            />
          )}
          {screen === "live" && (
            <LiveScreen
              deployment={deployment}
              plan={analysis.plan}
              onDeployAnother={startOver}
            />
          )}
        </div>
      </div>
    </HomeContext.Provider>
  );
}
