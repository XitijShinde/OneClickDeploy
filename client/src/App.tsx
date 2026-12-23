import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { Navbar } from "./components/Navbar";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { HomeContext } from "./components/TopBar";
import { savedProjectId, useAnalysis } from "./lib/analysis";
import { useAuth } from "./lib/auth";
import { deploymentIdFromUrl, useDeployment } from "./lib/deployment";
import {
  clearPendingDeployProject,
  getPendingDeployProject,
  savePendingDeployProject,
} from "./lib/pendingDeploy";
import { screenOf } from "./lib/screen";
import { useVercel } from "./lib/vercel";
import { AuthCallbackPage } from "./pages/AuthCallbackPage";
import { DashboardPage } from "./pages/DashboardPage";
import { LoginPage } from "./pages/LoginPage";
import { ProfilePage } from "./pages/ProfilePage";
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

function DeployWorkspace() {
  const { user, loading: authLoading, getAccessToken } = useAuth();
  const navigate = useNavigate();
  const {
    analysis,
    run,
    resume: resumeAnalysis,
    retry,
    reset,
    setError: setAnalysisError,
    projectId,
  } = useAnalysis();
  const {
    deployment,
    start,
    resume,
    reset: resetDeploy,
  } = useDeployment(projectId, getAccessToken);
  const { connection, disconnect, savePastedToken } = useVercel();
  const [resumedAfterLogin, setResumedAfterLogin] = useState(false);
  const claimingRef = useRef(false);
  const screen = screenOf(analysis, deployment);

  // Resume a deployment referenced in the URL once authenticated.
  useEffect(() => {
    const saved = deploymentIdFromUrl();
    if (saved && user && !authLoading) void resume(saved);
  }, [authLoading, resume, user]);

  // After signing in from a pending deploy click, verify ownership via
  // POST /api/projects/:id/claim before restoring ResultsScreen. Never auto-deploys.
  useEffect(() => {
    if (authLoading || !user || deploymentIdFromUrl() || projectId || claimingRef.current) return;
    const pendingId = getPendingDeployProject();
    if (!pendingId) return;

    claimingRef.current = true;
    const restore = async () => {
      try {
        const token = await getAccessToken();
        if (!token) {
          clearPendingDeployProject();
          return;
        }
        const response = await fetch(`/api/projects/${encodeURIComponent(pendingId)}/claim`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          credentials: "same-origin",
        });
        clearPendingDeployProject();
        if (!response.ok) {
          const data = (await response.json().catch(() => null)) as { error?: string } | null;
          setAnalysisError(
            data?.error ?? "That uploaded project expired or could not be verified. Please upload the zip again.",
          );
          return;
        }
        setResumedAfterLogin(true);
        resumeAnalysis(pendingId);
      } catch {
        clearPendingDeployProject();
        setAnalysisError("Could not restore your uploaded project. Please upload the zip again.");
      } finally {
        claimingRef.current = false;
      }
    };
    void restore();
  }, [authLoading, getAccessToken, projectId, resumeAnalysis, setAnalysisError, user]);

  // After a refresh, or coming back from another page, show the last upload
  // again. A pending deploy is handled above, once its owner is checked.
  useEffect(() => {
    if (authLoading || deploymentIdFromUrl() || projectId || claimingRef.current) return;
    if (user && getPendingDeployProject()) return;
    const saved = savedProjectId();
    if (saved) resumeAnalysis(saved);
  }, [authLoading, projectId, resumeAnalysis, user]);

  const startOver = () => {
    setResumedAfterLogin(false);
    clearPendingDeployProject();
    resetDeploy();
    reset();
  };

  const handleDeploy = (env: Record<string, string>) => {
    if (!user) {
      if (projectId) savePendingDeployProject(projectId);
      navigate("/login?next=/");
      return;
    }
    setResumedAfterLogin(false);
    void start(env);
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

  return (
    <HomeContext.Provider value={screen === "upload" ? null : startOver}>
      <div className="flex min-h-full flex-col fit:h-full fit:overflow-hidden">
        <Navbar onHomeClick={screen === "upload" ? undefined : startOver} />
        <div
          key={screen}
          className="flex min-h-0 flex-1 animate-screen flex-col"
        >
          {screen === "upload" && (
            <UploadScreen error={analysis.error} onFile={run} hideHeader />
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
              resumedAfterLogin={resumedAfterLogin}
              onDeploy={handleDeploy}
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

function PageShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-full flex-col">
      <Navbar />
      {children}
    </div>
  );
}

export default function App() {
  if (showKit && Kit) {
    return (
      <Suspense fallback={null}>
        <Kit />
      </Suspense>
    );
  }

  return (
    <Routes>
      <Route path="/" element={<DeployWorkspace />} />
      <Route
        path="/login"
        element={
          <PageShell>
            <LoginPage />
          </PageShell>
        }
      />
      <Route
        path="/auth/callback"
        element={
          <PageShell>
            <AuthCallbackPage />
          </PageShell>
        }
      />
      <Route
        path="/dashboard"
        element={
          <PageShell>
            <ProtectedRoute>
              <DashboardPage />
            </ProtectedRoute>
          </PageShell>
        }
      />
      <Route
        path="/profile"
        element={
          <PageShell>
            <ProtectedRoute>
              <ProfilePage />
            </ProtectedRoute>
          </PageShell>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
