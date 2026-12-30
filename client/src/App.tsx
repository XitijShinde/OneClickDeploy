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
import { Snow } from "./components/Snow";
import { saveUpdateTarget, usePreviousProject } from "./lib/previousProject";
import { screenOf } from "./lib/screen";
import { useVercel } from "./lib/vercel";
import { AuthCallbackPage } from "./pages/AuthCallbackPage";
import { ConnectedAccountsPage } from "./pages/ConnectedAccountsPage";
import { DashboardPage } from "./pages/DashboardPage";
import { LoginPage } from "./pages/LoginPage";
import { ProfilePage } from "./pages/ProfilePage";
import { ProjectDetailsPage } from "./pages/ProjectDetailsPage";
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
  const vercel = useVercel(getAccessToken, user?.id ?? null);
  const { connection } = vercel;
  const earlier = usePreviousProject(projectId, user?.id ?? null, getAccessToken);
  const [resumedAfterLogin, setResumedAfterLogin] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const claimingRef = useRef(false);
  const screen = screenOf(analysis, deployment);

  // Surface Vercel OAuth cancellation/errors or post-deletion confirmation.
  useEffect(() => {
    const url = new URL(window.location.href);
    const deleted = url.searchParams.get("account_deleted");
    if (deleted) {
      url.searchParams.delete("account_deleted");
      window.history.replaceState(null, "", url.toString());
      setAccountNotice(
        deleted === "pending"
          ? "Your OneClick Deploy account was deleted. Remaining local cleanup will finish automatically. Hosted Vercel and Render websites remain online."
          : "Your OneClick Deploy account has been deleted. Externally hosted Vercel and Render websites remain online.",
      );
    }

    const vercelErr = url.searchParams.get("vercel_error");
    if (!vercelErr) return;
    url.searchParams.delete("vercel_error");
    window.history.replaceState(null, "", url.toString());
    vercel.setError(
      vercelErr === "cancelled"
        ? "Vercel authorization was cancelled. Click Connect Vercel to try again."
        : vercelErr === "forbidden"
          ? "Vercel authorization did not match your signed-in account. Please try again."
          : vercelErr === "deleting"
            ? "Account deletion is currently in progress."
            : vercelErr === "state"
              ? "Your Vercel authorization session expired or was already used. Please try again."
              : vercelErr === "storage"
                ? "Connected to Vercel, but we could not save the connection securely. Please try again."
                : "Could not finish connecting your Vercel account. Please try again.",
    );
  }, [vercel.setError]);

  // Resume a deployment referenced in the URL once authenticated.
  useEffect(() => {
    const saved = deploymentIdFromUrl();
    if (saved && user && !authLoading) void resume(saved);
  }, [authLoading, resume, user]);

  // After signing in or returning from Vercel OAuth, verify ownership via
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
        void vercel.refresh();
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
  }, [authLoading, getAccessToken, projectId, resumeAnalysis, setAnalysisError, user, vercel.refresh]);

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
    vercel.setError(null);
    clearPendingDeployProject();
    resetDeploy();
    reset();
    earlier.clear();
  };

  // Once a deploy is running, a later upload must not update this project
  // without being asked.
  useEffect(() => {
    if (deployment.phase === "running") saveUpdateTarget(null);
  }, [deployment.phase]);

  const handleConnectVercel = () => {
    // The connection is saved to a user, so signing in has to come first.
    if (!user) {
      if (projectId) savePendingDeployProject(projectId);
      navigate("/login?next=/");
      return;
    }
    void vercel.connect(() => {
      if (projectId) savePendingDeployProject(projectId);
    });
  };

  const handleDeploy = (env: Record<string, string>, siteName?: string) => {
    if (!user) {
      if (projectId) savePendingDeployProject(projectId);
      navigate("/login?next=/");
      return;
    }
    setResumedAfterLogin(false);
    void start(env, earlier.choice === "update" ? earlier.previous?.id : undefined, siteName);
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
            <UploadScreen
              error={vercel.error ?? analysis.error}
              notice={accountNotice}
              onFile={run}
              hideHeader
              updating={earlier.target?.name}
              onStopUpdating={earlier.clear}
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
              vercelLoading={vercel.loading}
              vercelConnecting={vercel.connecting}
              vercelError={vercel.error}
              onConnectVercel={handleConnectVercel}
              onDisconnectVercel={vercel.disconnect}
              onSaveVercelToken={vercel.savePastedToken}
              resumedAfterLogin={resumedAfterLogin}
              previous={earlier.previous}
              checkingPrevious={earlier.checking}
              updateChoice={earlier.choice}
              onChooseUpdate={earlier.setChoice}
              projectId={projectId}
              userId={user?.id ?? null}
              getAccessToken={getAccessToken}
              starting={deployment.phase === "starting"}
              deployError={deployment.error}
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
    <>
      <Snow />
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
          path="/dashboard/accounts"
          element={
            <PageShell>
              <ProtectedRoute>
                <ConnectedAccountsPage />
              </ProtectedRoute>
            </PageShell>
          }
        />
        <Route
          path="/dashboard/projects/:projectId"
          element={
            <PageShell>
              <ProtectedRoute>
                <ProjectDetailsPage />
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
    </>
  );
}
