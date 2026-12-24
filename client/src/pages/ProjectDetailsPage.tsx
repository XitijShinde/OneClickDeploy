import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { DeployEvent, Diagnosis, LogLine } from "../../../shared/plan";
import { ProjectActionModal, useUploadNewVersion, type ProjectModalKind } from "../components/ProjectActionsMenu";
import {
  ProviderBadge,
  StatusBadge,
  deletionOriginLabel,
  displayHost,
  formatTimestamp,
  historicalOutcomeLabel,
  projectTypeLabel,
  safeExternalUrl,
} from "../components/StatusBadge";
import { Button, Card, Chip, CopyButton, Icon, Spinner } from "../components/ui";
import { useAuth } from "../lib/auth";
import {
  DashboardApiError,
  archiveDashboardProject,
  deleteHostedVercelProject,
  fetchProjectDeployments,
  fetchProjectDetails,
  fetchProjectOperations,
  fetchRuntimeDeployment,
  redeployVercelProject,
  renameDashboardProject,
  restoreDashboardProject,
  syncDashboardProject,
  type ComponentDeploymentRecord,
  type DeploymentOperationRecord,
  type ProjectDeploymentsResult,
  type ProjectDetailsResult,
} from "../lib/dashboard";
import { fetchHostingAccounts, type SafeHostingAccount } from "../lib/hostingAccounts";

const PAGE_SIZE = 10;

type NoticeState = {
  tone: "ok" | "warn" | "bad";
  text: string;
  linkTo?: string;
  linkLabel?: string;
};

function UploadNewVersionButton({ id, name }: { id: string; name: string }) {
  const upload = useUploadNewVersion({ id, name });
  return <Button look="primary" onClick={upload}>Upload new version</Button>;
}

export function ProjectDetailsPage() {
  const { projectId = "" } = useParams<{ projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { getAccessToken } = useAuth();

  const [details, setDetails] = useState<ProjectDetailsResult | null>(null);
  const [history, setHistory] = useState<ProjectDeploymentsResult | null>(null);
  const [operations, setOperations] = useState<DeploymentOperationRecord[]>([]);
  const [vercelAccount, setVercelAccount] = useState<SafeHostingAccount | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);

  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [modal, setModal] = useState<ProjectModalKind>(null);
  const [syncing, setSyncing] = useState(false);

  // Live SSE redeploy progress state
  const [watchingId, setWatchingId] = useState<string | null>(searchParams.get("watch"));
  const [liveEvents, setLiveEvents] = useState<DeployEvent[]>([]);
  const [liveLogs, setLiveLogs] = useState<LogLine[]>([]);
  const [liveDiagnoses, setLiveDiagnoses] = useState<Diagnosis[]>([]);
  const [liveDoneStatus, setLiveDoneStatus] = useState<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);

  // Historical runtime logs & diagnoses viewer
  const [logTarget, setLogTarget] = useState<string | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsMessage, setLogsMessage] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [diagnoses, setDiagnoses] = useState<Diagnosis[]>([]);

  const loadAll = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      setNotFound(false);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const [proj, deps, ops, hosting] = await Promise.all([
          fetchProjectDetails(token, projectId, signal),
          fetchProjectDeployments(token, projectId, page, PAGE_SIZE, signal),
          fetchProjectOperations(token, projectId, 15, signal).catch(() => ({ items: [] })),
          fetchHostingAccounts(token, signal).catch(() => null),
        ]);
        setDetails(proj);
        setHistory(deps);
        setOperations(ops.items);
        setVercelAccount(hosting?.accounts.find((a) => a.provider === "vercel") ?? null);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof DashboardApiError && err.status === 404) {
          setNotFound(true);
        } else {
          setError(err instanceof Error ? err.message : "Could not load project details.");
        }
      } finally {
        if (!silent && !signal?.aborted) setLoading(false);
      }
    },
    [getAccessToken, page, projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  // Authenticated SSE stream watcher for active redeployment progress (never puts token in URL).
  useEffect(() => {
    if (!watchingId) return;
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;

    setLiveEvents([]);
    setLiveLogs([]);
    setLiveDiagnoses([]);
    setLiveDoneStatus(null);

    (async () => {
      try {
        const token = await getAccessToken();
        if (!token || controller.signal.aborted) return;
        const response = await fetch(`/api/deployments/${encodeURIComponent(watchingId)}/stream`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          setLiveDoneStatus("unavailable");
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          let split = buffer.indexOf("\n\n");
          while (split !== -1) {
            const chunk = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of chunk.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              try {
                const payload = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
                if (eventName === "deploy_event") {
                  setLiveEvents((prev) => [...prev.slice(-40), payload as unknown as DeployEvent]);
                } else if (eventName === "log" && payload.line) {
                  setLiveLogs((prev) => [...prev.slice(-200), payload.line as LogLine]);
                } else if (eventName === "diagnosis") {
                  setLiveDiagnoses((prev) => [...prev, payload as unknown as Diagnosis]);
                } else if (eventName === "deploy_done") {
                  const status = String(payload.status ?? "done");
                  setLiveDoneStatus(status);
                  setNotice({
                    tone: status === "live" ? "ok" : "bad",
                    text:
                      status === "live"
                        ? "Redeployment completed and is now live on Vercel."
                        : "Redeployment did not succeed. Review the diagnosis and logs below.",
                  });
                  await loadAll(undefined, true);
                }
              } catch {
                // Ignore malformed SSE event chunks.
              }
            }
            split = buffer.indexOf("\n\n");
          }
        }
      } catch {
        if (!controller.signal.aborted) {
          setLiveDoneStatus("unavailable");
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [getAccessToken, loadAll, watchingId]);

  const handleViewLogs = async (appDeploymentId: string) => {
    if (logTarget === appDeploymentId) {
      setLogTarget(null);
      setLogs([]);
      setDiagnoses([]);
      setLogsMessage(null);
      return;
    }

    setLogTarget(appDeploymentId);
    setLogsLoading(true);
    setLogs([]);
    setDiagnoses([]);
    setLogsMessage(null);

    try {
      const token = await getAccessToken();
      if (!token) return;
      const runtime = await fetchRuntimeDeployment(token, appDeploymentId);
      const lines = runtime.logs ?? [];
      const diag = runtime.diagnoses ?? [];
      setLogs(lines);
      setDiagnoses(diag);
      if (lines.length === 0 && diag.length === 0) {
        setLogsMessage("No runtime build logs were recorded for this deployment.");
      }
    } catch (err) {
      if (err instanceof DashboardApiError && err.status === 404) {
        setLogsMessage(
          "Runtime build logs are no longer available on the server. Summary status and errors are preserved above.",
        );
      } else {
        setLogsMessage("Could not load runtime logs for this deployment.");
      }
    } finally {
      setLogsLoading(false);
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    setNotice(null);
    try {
      const token = await getAccessToken();
      if (!token) return;
      const res = await syncDashboardProject(token, projectId);
      setNotice({
        tone:
          res.outcome === "synced"
            ? "ok"
            : res.outcome === "deleted" || res.outcome === "reconnect_required" || res.outcome === "rate_limited"
              ? "warn"
              : "bad",
        text: res.note ?? "Synchronized project status with Vercel.",
        ...(res.outcome === "reconnect_required"
          ? { linkTo: "/dashboard/accounts", linkLabel: "Reconnect Vercel" }
          : {}),
      });
      await loadAll(undefined, true);
    } catch (err) {
      setNotice({
        tone: err instanceof DashboardApiError && err.status === 429 ? "warn" : "bad",
        text: err instanceof Error ? err.message : "Could not refresh status from Vercel.",
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleActionError = (err: unknown): never => {
    if (err instanceof DashboardApiError) {
      if (err.reconnectRequired) {
        setNotice({
          tone: "warn",
          text: err.message,
          linkTo: "/dashboard/accounts",
          linkLabel: "Reconnect Vercel",
        });
      } else if (err.requiresReupload) {
        setNotice({
          tone: "warn",
          text: err.message,
          linkTo: "/",
          linkLabel: "Upload project again",
        });
      }
    }
    throw err;
  };

  if (loading) {
    return (
      <main className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col gap-5 px-5 py-8 sm:px-8">
        <div className="h-32 animate-pulse rounded-card border border-line bg-surface-1" />
        <div className="grid gap-4 md:grid-cols-2">
          <div className="h-44 animate-pulse rounded-card border border-line bg-surface-1" />
          <div className="h-44 animate-pulse rounded-card border border-line bg-surface-1" />
        </div>
        <div className="h-64 animate-pulse rounded-card border border-line bg-surface-1" />
      </main>
    );
  }

  if (notFound) {
    return (
      <main className="mx-auto flex w-full max-w-[720px] flex-1 flex-col justify-center px-5 py-12">
        <Card className="p-8 text-center">
          <h1 className="text-xl font-medium text-text">Project not found</h1>
          <p className="mt-2 text-sm text-muted">
            This project doesn&apos;t exist or belongs to a different account.
          </p>
          <Link
            to="/dashboard"
            className="mt-6 inline-flex h-10 items-center justify-center rounded-full border border-line-strong px-5 text-sm font-medium text-text transition-colors hover:border-accent"
          >
            Back to dashboard
          </Link>
        </Card>
      </main>
    );
  }

  if (error || !details) {
    return (
      <main className="mx-auto flex w-full max-w-[720px] flex-1 flex-col justify-center px-5 py-12">
        <Card className="p-8 text-center">
          <h1 className="text-xl font-medium text-text">Couldn&apos;t load project</h1>
          <p className="mt-2 text-sm text-bad-text">{error ?? "Please try again."}</p>
          <div className="mt-6 flex justify-center gap-3">
            <Button onClick={() => void loadAll()}>Retry</Button>
            <Link
              to="/dashboard"
              className="inline-flex h-10 items-center justify-center rounded-full border border-line px-5 text-sm text-muted transition-colors hover:border-line-strong hover:text-text"
            >
              Back to dashboard
            </Link>
          </div>
        </Card>
      </main>
    );
  }

  const { project, components, effectiveStatus, isDeleted, isPartiallyDeleted, deletionOrigin, providers } = details;
  const activeComponents = [components.frontend, components.backend].filter(
    (item): item is ComponentDeploymentRecord => item !== null,
  );
  const hasVercel = providers.includes("vercel");
  const hasRender = providers.includes("render");
  const isArchived = Boolean(project.archivedAt);
  const isDeletedOnProvider = isDeleted || project.providerState === "deleted";

  return (
    <main className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col gap-6 px-5 py-8 sm:px-8">
      <div>
        <Link to="/dashboard" className="text-sm text-muted transition-colors hover:text-text">
          ← Back to dashboard
        </Link>
      </div>

      {notice && (
        <div
          role={notice.tone === "bad" ? "alert" : "status"}
          className={`flex flex-wrap items-center justify-between gap-3 rounded-row border px-4 py-3 text-sm ${
            notice.tone === "bad"
              ? "border-bad-line bg-bad-bg text-bad-text"
              : notice.tone === "warn"
                ? "border-warn-line bg-warn-bg text-warn-text"
                : "border-line-strong bg-surface-2 text-text"
          }`}
        >
          <span>{notice.text}</span>
          <div className="flex items-center gap-3">
            {notice.linkTo && notice.linkLabel && (
              <Link to={notice.linkTo} className="font-medium text-accent underline underline-offset-4">
                {notice.linkLabel}
              </Link>
            )}
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="cursor-pointer text-xs text-muted hover:text-text"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Project header */}
      <Card className="p-6 sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full border border-line bg-surface-2 px-2.5 py-0.5 font-mono text-[11px] text-muted">
                {projectTypeLabel(project.projectType)}
              </span>
              {project.framework && (
                <span className="font-mono text-xs text-muted">{project.framework}</span>
              )}
              {isArchived && <Chip tone="warn">Archived</Chip>}
              {isPartiallyDeleted && <Chip tone="bad">Vercel deleted</Chip>}
            </div>
            <h1 className="mt-2 truncate text-2xl font-medium tracking-tight text-text sm:text-3xl">
              {project.name}
            </h1>
            <p className="mt-1 font-mono text-xs text-muted">
              Created {formatTimestamp(project.createdAt)} · Last deploy{" "}
              {formatTimestamp(details.latestDeploymentAt)}
              {project.lastSyncedAt && ` · Last synced ${formatTimestamp(project.lastSyncedAt)}`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {providers.map((provider) => (
              <ProviderBadge key={provider} provider={provider} />
            ))}
            <StatusBadge
              status={effectiveStatus}
              label={isDeleted ? deletionOriginLabel(deletionOrigin) : undefined}
            />
          </div>
        </div>

        {/* Action controls */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center gap-2">
            {!isArchived && !isDeletedOnProvider && <UploadNewVersionButton id={project.id} name={project.name} />}
            {hasVercel && !isArchived && !isDeletedOnProvider && (
              <Button onClick={() => setModal("redeploy")}>
                Rebuild same code
              </Button>
            )}
            {hasVercel && (
              <Button onClick={() => void handleSync()} disabled={syncing}>
                {syncing && <Spinner />}
                <span>{syncing ? "Refreshing…" : "Refresh status"}</span>
              </Button>
            )}
            <Button onClick={() => setModal("rename")}>Rename</Button>
            {isArchived ? (
              <Button onClick={() => setModal("restore")}>Restore</Button>
            ) : (
              <Button onClick={() => setModal("archive")}>Archive</Button>
            )}
          </div>

          {hasVercel && !isDeletedOnProvider && (
            <Button
              onClick={() => setModal("delete")}
              className="border-bad-line text-bad-text hover:border-bad"
            >
              Delete hosted Vercel project
            </Button>
          )}
        </div>

        <p className="mt-4 text-xs text-muted">
          Provider status, archival state, and deployment history are tracked separately. Archiving hides this project without affecting hosted sites.
        </p>

        {hasVercel && vercelAccount && (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-3 text-xs text-muted">
            <span>
              Vercel account:{" "}
              <strong className="font-medium text-text">
                {vercelAccount.status === "connected" ? vercelAccount.accountName : "Disconnected"}
              </strong>
              {vercelAccount.isTeam && vercelAccount.status === "connected" ? " (Team)" : ""}
            </span>
            {project.vercelProjectId && (
              <span className="font-mono text-dim">Project ID: {project.vercelProjectId}</span>
            )}
            {vercelAccount.status !== "connected" && (
              <Link to="/dashboard/accounts" className="font-medium text-accent underline underline-offset-4">
                Reconnect Vercel
              </Link>
            )}
          </div>
        )}
      </Card>

      {/* Live redeployment progress (SSE) */}
      {watchingId && (
        <Card className="p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              {!liveDoneStatus && <Spinner />}
              <h2 className="text-base font-medium text-text">
                {liveDoneStatus === "live"
                  ? "Redeployment live"
                  : liveDoneStatus === "failed"
                    ? "Redeployment failed"
                    : liveDoneStatus === "unavailable"
                      ? "Live stream ended"
                      : "Live redeployment progress"}
              </h2>
            </div>
            <Button
              onClick={() => {
                streamAbortRef.current?.abort();
                setWatchingId(null);
                searchParams.delete("watch");
                setSearchParams(searchParams, { replace: true });
              }}
              className="h-7 px-3 text-xs"
            >
              Close
            </Button>
          </div>

          {liveEvents.length > 0 && (
            <ul className="mt-3 space-y-1.5 text-xs">
              {liveEvents.map((ev, idx) => (
                <li key={idx} className="flex items-center gap-2 text-muted">
                  <span className={`font-mono uppercase ${ev.status === "failed" ? "text-bad-text" : ev.status === "done" ? "text-accent" : "text-warn-text"}`}>
                    {ev.stage}
                  </span>
                  <span>{ev.detail}</span>
                </li>
              ))}
            </ul>
          )}

          {liveLogs.length > 0 && (
            <pre className="mt-3 max-h-56 overflow-y-auto rounded-code border border-line bg-bg p-3 font-mono text-[11px] leading-relaxed text-muted whitespace-pre-wrap">
              {liveLogs.map((line, idx) => (
                <span
                  key={idx}
                  className={`block ${
                    line.level === "error"
                      ? "text-bad-text"
                      : line.level === "warn"
                        ? "text-warn-text"
                        : ""
                  }`}
                >
                  {line.text}
                </span>
              ))}
            </pre>
          )}

          {liveDiagnoses.length > 0 && (
            <div className="mt-3 space-y-2">
              {liveDiagnoses.map((d, idx) => (
                <DiagnosisCard key={idx} diagnosis={d} />
              ))}
            </div>
          )}
        </Card>
      )}

      {/* Current component status cards */}
      <section className="grid gap-4 md:grid-cols-2" aria-label="Hosting components">
        {activeComponents.map((component) => {
          const compEffective = component.effectiveStatus ?? component.status;
          const isCompDeleted =
            compEffective === "deleted" ||
            Boolean(component.providerDeletedAt) ||
            (component.provider === "vercel" && project.providerState === "deleted");
          const url = isCompDeleted ? null : safeExternalUrl(component.liveUrl);
          const hist = isCompDeleted
            ? historicalOutcomeLabel(component.historicalOutcome, "detail")
            : null;
          return (
            <Card key={component.id} className="p-5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-medium capitalize text-text">
                    {component.componentType}
                  </h2>
                  <ProviderBadge provider={component.provider} />
                </div>
                <StatusBadge
                  status={isCompDeleted ? "deleted" : compEffective}
                  label={isCompDeleted ? "Unavailable" : undefined}
                />
              </div>

              <div className="mt-4 space-y-2.5 text-sm">
                {url ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-line bg-surface-2 px-3 py-2">
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="truncate font-mono text-xs text-text hover:text-accent"
                    >
                      {displayHost(url)}
                    </a>
                    <div className="flex items-center gap-2">
                      <CopyButton text={url} label="Copy" className="h-7 px-2.5 text-xs" />
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex h-7 items-center gap-1 rounded-full bg-text px-2.5 text-xs font-medium text-ink"
                      >
                        <span>Open</span>
                        <Icon name="arrowUpRight" size={12} />
                      </a>
                    </div>
                  </div>
                ) : isCompDeleted ? (
                  <p className="rounded-row border border-line bg-surface-2 px-3 py-2 text-xs text-muted">
                    {deletionOriginLabel(component.deletionOrigin ?? deletionOrigin)}.
                    {hist ? ` ${hist}.` : ""} Historical records remain preserved.
                  </p>
                ) : (
                  <p className="text-xs text-dim">No live URL recorded.</p>
                )}

                {component.errorSummary && (
                  <p className="rounded-row border border-bad-line bg-bad-bg px-3 py-2 text-xs text-bad-text">
                    {component.errorSummary}
                  </p>
                )}

                <dl className="grid grid-cols-2 gap-2 pt-1 text-xs">
                  <div>
                    <dt className="text-dim">Provider deploy ID</dt>
                    <dd className="truncate font-mono text-muted">
                      {component.providerDeploymentId ?? "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-dim">Service / Project</dt>
                    <dd className="truncate font-mono text-muted">
                      {component.vercelProjectId ?? component.providerResourceId ?? "—"}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>
          );
        })}
      </section>

      {/* Deployment attempt history */}
      <Card className="p-5 sm:p-6">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-lg font-medium tracking-tight text-text">Deployment history</h2>
          {history && (
            <span className="font-mono text-xs text-muted">
              {history.total} record{history.total === 1 ? "" : "s"}
            </span>
          )}
        </div>

        {!history || history.items.length === 0 ? (
          <p className="mt-4 rounded-row border border-dashed border-line bg-surface-2 px-4 py-10 text-center text-sm text-muted">
            No deployment attempts recorded yet.
          </p>
        ) : (
          <div className="mt-4 space-y-3">
            {history.items.map((item) => {
              const itemEffective = item.effectiveStatus ?? item.status;
              const isItemDeleted =
                itemEffective === "deleted" ||
                Boolean(item.providerDeletedAt) ||
                (item.provider === "vercel" && project.providerState === "deleted");
              const url = isItemDeleted ? null : safeExternalUrl(item.liveUrl);
              const hist = isItemDeleted
                ? historicalOutcomeLabel(item.historicalOutcome, "detail")
                : null;
              const isLogsOpen = logTarget === item.appDeploymentId;
              return (
                <div
                  key={item.id}
                  className="rounded-row border border-line bg-surface-2 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <ProviderBadge provider={item.provider} />
                      <span className="font-mono text-xs text-muted capitalize">
                        {item.componentType}
                      </span>
                      <StatusBadge
                        status={isItemDeleted ? "deleted" : itemEffective}
                        label={isItemDeleted ? "Deleted" : undefined}
                      />
                      <Chip tone="neutral">{item.triggerType === "redeploy" ? "Redeploy" : "Upload"}</Chip>
                      {isItemDeleted && hist && (
                        <span className="text-xs text-muted">{hist}</span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs text-muted">
                        {formatTimestamp(item.createdAt)}
                      </span>
                      <Button
                        onClick={() => void handleViewLogs(item.appDeploymentId)}
                        className="h-7 px-3 text-xs"
                      >
                        {isLogsOpen ? "Hide logs" : "View logs & diagnosis"}
                      </Button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted">
                    <span>
                      Deploy ID:{" "}
                      <code className="font-mono text-text">
                        {item.providerDeploymentId ?? "—"}
                      </code>
                    </span>
                    {item.completedAt && (
                      <span>Completed: {formatTimestamp(item.completedAt)}</span>
                    )}
                    {isItemDeleted && (
                      <span>{deletionOriginLabel(item.deletionOrigin ?? deletionOrigin)}</span>
                    )}
                    {item.lastSyncedAt && (
                      <span>Synced: {formatTimestamp(item.lastSyncedAt)}</span>
                    )}
                    {url && (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="font-mono text-accent hover:underline"
                      >
                        {displayHost(url)}
                      </a>
                    )}
                  </div>

                  {item.errorSummary && (
                    <p className="mt-2.5 rounded-row border border-bad-line bg-bad-bg px-3 py-2 text-xs text-bad-text">
                      {item.errorSummary}
                    </p>
                  )}

                  {isLogsOpen && (
                    <div className="mt-3 space-y-3 rounded-code border border-line bg-bg p-3">
                      {logsLoading ? (
                        <div className="flex items-center gap-2 text-xs text-muted">
                          <Spinner />
                          <span>Loading sanitized logs…</span>
                        </div>
                      ) : (
                        <>
                          {diagnoses.length > 0 && (
                            <div className="space-y-2">
                              {diagnoses.map((d, idx) => (
                                <DiagnosisCard key={idx} diagnosis={d} />
                              ))}
                            </div>
                          )}
                          {logs.length > 0 ? (
                            <pre className="max-h-64 overflow-y-auto font-mono text-[11px] leading-relaxed text-muted whitespace-pre-wrap">
                              {logs.map((line, idx) => (
                                <span
                                  key={idx}
                                  className={`block ${
                                    line.level === "error"
                                      ? "text-bad-text"
                                      : line.level === "warn"
                                        ? "text-warn-text"
                                        : ""
                                  }`}
                                >
                                  {line.text}
                                </span>
                              ))}
                            </pre>
                          ) : (
                            logsMessage && <p className="text-xs text-muted">{logsMessage}</p>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {history && history.totalPages > 1 && (
          <div className="mt-5 flex items-center justify-between border-t border-line pt-4 text-sm">
            <span className="font-mono text-xs text-muted">
              Page {history.page} of {history.totalPages}
            </span>
            <div className="flex gap-2">
              <Button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={history.page <= 1}
                className="h-9 px-3.5 text-xs"
              >
                Previous
              </Button>
              <Button
                onClick={() => setPage((p) => Math.min(history.totalPages, p + 1))}
                disabled={history.page >= history.totalPages}
                className="h-9 px-3.5 text-xs"
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Recent project activity / audit history */}
      {operations.length > 0 && (
        <Card className="p-5 sm:p-6">
          <h2 className="text-base font-medium text-text">Recent activity</h2>
          <ul className="mt-3 space-y-2 text-xs">
            {operations.map((op) => (
              <li
                key={op.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-line bg-surface-2 px-3.5 py-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Chip tone={op.status === "failed" ? "bad" : op.status === "succeeded" ? "ok" : "neutral"}>
                    {op.operation.replace(/_/g, " ")}
                  </Chip>
                  <span className="text-muted">{op.detail ?? op.status}</span>
                </div>
                <span className="font-mono text-dim">{formatTimestamp(op.createdAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {modal && (
        <ProjectActionModal
          kind={modal}
          projectName={project.name}
          hasRender={hasRender}
          onClose={() => setModal(null)}
          callbacks={{
            onRedeploy: async () => {
              try {
                const token = await getAccessToken();
                if (!token) throw new Error("Please sign in again.");
                const res = await redeployVercelProject(token, project.id, {
                  idempotencyKey: crypto.randomUUID(),
                });
                setWatchingId(res.deploymentId);
                setNotice({
                  tone: "ok",
                  text: res.deduped
                    ? "Redeployment is already running for this request."
                    : "Redeployment queued on Vercel. Live progress will appear below.",
                });
                await loadAll(undefined, true);
              } catch (err) {
                handleActionError(err);
              }
            },
            onRename: async (newName) => {
              const token = await getAccessToken();
              if (!token) throw new Error("Please sign in again.");
              await renameDashboardProject(token, project.id, newName);
              setNotice({ tone: "ok", text: `Renamed project to "${newName}".` });
              await loadAll(undefined, true);
            },
            onArchive: async () => {
              const token = await getAccessToken();
              if (!token) throw new Error("Please sign in again.");
              await archiveDashboardProject(token, project.id);
              setNotice({
                tone: "ok",
                text: `Archived "${project.name}". The hosted website was not changed.`,
              });
              await loadAll(undefined, true);
            },
            onRestore: async () => {
              const token = await getAccessToken();
              if (!token) throw new Error("Please sign in again.");
              await restoreDashboardProject(token, project.id);
              setNotice({ tone: "ok", text: `Restored "${project.name}" to your active dashboard.` });
              await loadAll(undefined, true);
            },
            onDeleteVercel: async (confirmName) => {
              try {
                const token = await getAccessToken();
                if (!token) throw new Error("Please sign in again.");
                const res = await deleteHostedVercelProject(token, project.id, confirmName);
                setNotice({ tone: "ok", text: res.message });
                await loadAll(undefined, true);
              } catch (err) {
                handleActionError(err);
              }
            },
          }}
        />
      )}
    </main>
  );
}

function DiagnosisCard({ diagnosis }: { diagnosis: Diagnosis }) {
  return (
    <div className="rounded-row border border-bad-line bg-bad-bg p-3 text-xs text-bad-text">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-medium text-text">{diagnosis.headline}</strong>
        <Chip tone="neutral">{diagnosis.source === "rules+ai" ? "Explained by AI" : "Known problem"}</Chip>
      </div>
      <p className="mt-1 text-muted">{diagnosis.whatHappened}</p>
      {diagnosis.fixSteps.length > 0 && (
        <ol className="mt-2 list-inside list-decimal space-y-0.5 text-muted">
          {diagnosis.fixSteps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      )}
    </div>
  );
}
