import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { LogLine } from "../../../shared/plan";
import {
  ProviderBadge,
  StatusBadge,
  displayHost,
  formatTimestamp,
  projectTypeLabel,
  safeExternalUrl,
} from "../components/StatusBadge";
import { Button, Card, CopyButton, Icon, Spinner } from "../components/ui";
import { useAuth } from "../lib/auth";
import {
  DashboardApiError,
  fetchProjectDeployments,
  fetchProjectDetails,
  fetchRuntimeDeployment,
  type ComponentDeploymentRecord,
  type ProjectDeploymentsResult,
  type ProjectDetailsResult,
} from "../lib/dashboard";

const PAGE_SIZE = 10;

export function ProjectDetailsPage() {
  const { projectId = "" } = useParams<{ projectId: string }>();
  const { getAccessToken } = useAuth();

  const [details, setDetails] = useState<ProjectDetailsResult | null>(null);
  const [history, setHistory] = useState<ProjectDeploymentsResult | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);

  const [logTarget, setLogTarget] = useState<string | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsMessage, setLogsMessage] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      setNotFound(false);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const [proj, deps] = await Promise.all([
          fetchProjectDetails(token, projectId, signal),
          fetchProjectDeployments(token, projectId, page, PAGE_SIZE, signal),
        ]);
        setDetails(proj);
        setHistory(deps);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof DashboardApiError && err.status === 404) {
          setNotFound(true);
        } else {
          setError(err instanceof Error ? err.message : "Could not load project details.");
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [getAccessToken, page, projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const handleViewLogs = async (appDeploymentId: string) => {
    if (logTarget === appDeploymentId) {
      setLogTarget(null);
      setLogs([]);
      setLogsMessage(null);
      return;
    }

    setLogTarget(appDeploymentId);
    setLogsLoading(true);
    setLogs([]);
    setLogsMessage(null);

    try {
      const token = await getAccessToken();
      if (!token) return;
      const runtime = await fetchRuntimeDeployment(token, appDeploymentId);
      const lines = runtime.logs ?? [];
      setLogs(lines);
      if (lines.length === 0) {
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

  const { project, components, overallStatus, providers } = details;
  const activeComponents = [components.frontend, components.backend].filter(
    (item): item is ComponentDeploymentRecord => item !== null,
  );

  return (
    <main className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col gap-6 px-5 py-8 sm:px-8">
      <div>
        <Link to="/dashboard" className="text-sm text-muted transition-colors hover:text-text">
          ← Back to dashboard
        </Link>
      </div>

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
            </div>
            <h1 className="mt-2 truncate text-2xl font-medium tracking-tight text-text sm:text-3xl">
              {project.name}
            </h1>
            <p className="mt-1 font-mono text-xs text-muted">
              Created {formatTimestamp(project.createdAt)} · Last deploy{" "}
              {formatTimestamp(details.latestDeploymentAt)}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {providers.map((provider) => (
              <ProviderBadge key={provider} provider={provider} />
            ))}
            <StatusBadge status={overallStatus} />
          </div>
        </div>

        <p className="mt-4 border-t border-line pt-3 text-xs text-muted">
          Status reflects the last-known deployment result recorded by OneClick Deploy, not a live uptime probe.
        </p>
      </Card>

      {/* Current component status cards */}
      <section className="grid gap-4 md:grid-cols-2" aria-label="Hosting components">
        {activeComponents.map((component) => {
          const url = safeExternalUrl(component.liveUrl);
          return (
            <Card key={component.id} className="p-5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-medium capitalize text-text">
                    {component.componentType}
                  </h2>
                  <ProviderBadge provider={component.provider} />
                </div>
                <StatusBadge status={component.status} />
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
                    <dt className="text-dim">Service / Project ID</dt>
                    <dd className="truncate font-mono text-muted">
                      {component.providerResourceId ?? "—"}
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
              const url = safeExternalUrl(item.liveUrl);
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
                      <StatusBadge status={item.status} />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs text-muted">
                        {formatTimestamp(item.createdAt)}
                      </span>
                      <Button
                        onClick={() => void handleViewLogs(item.appDeploymentId)}
                        className="h-7 px-3 text-xs"
                      >
                        {isLogsOpen ? "Hide logs" : "View logs"}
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
                    <div className="mt-3 rounded-code border border-line bg-bg p-3">
                      {logsLoading ? (
                        <div className="flex items-center gap-2 text-xs text-muted">
                          <Spinner />
                          <span>Loading sanitized logs…</span>
                        </div>
                      ) : logs.length > 0 ? (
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
                        <p className="text-xs text-muted">{logsMessage}</p>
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
    </main>
  );
}
