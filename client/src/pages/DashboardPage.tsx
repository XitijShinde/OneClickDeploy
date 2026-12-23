import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Avatar } from "../components/Navbar";
import {
  ProviderBadge,
  StatusBadge,
  displayHost,
  formatTimestamp,
  projectTypeLabel,
  safeExternalUrl,
} from "../components/StatusBadge";
import { Button, Card, CopyButton, Icon } from "../components/ui";
import { useAuth } from "../lib/auth";
import {
  DashboardApiError,
  fetchDashboardOverview,
  fetchDashboardProjects,
  type ComponentDeploymentRecord,
  type DashboardOverview,
  type ListProjectsResult,
  type NormalizedStatus,
  type ProjectListItem,
  type Provider,
} from "../lib/dashboard";

const STATUS_OPTIONS: Array<{ value: NormalizedStatus | ""; label: string }> = [
  { value: "", label: "All statuses" },
  { value: "live", label: "Live" },
  { value: "queued", label: "Queued" },
  { value: "building", label: "Building" },
  { value: "deploying", label: "Deploying" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

const PROVIDER_OPTIONS: Array<{ value: Provider | ""; label: string }> = [
  { value: "", label: "All hosts" },
  { value: "vercel", label: "Vercel" },
  { value: "render", label: "Render" },
];

const POLL_MS = 10_000;
const PAGE_SIZE = 8;

export function DashboardPage() {
  const { user, signOut, getAccessToken } = useAuth();
  const navigate = useNavigate();

  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [projects, setProjects] = useState<ListProjectsResult | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dbUnavailable, setDbUnavailable] = useState(false);

  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [provider, setProvider] = useState<Provider | "">("");
  const [status, setStatus] = useState<NormalizedStatus | "">("");
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const [page, setPage] = useState(1);

  // Debounce search input so typing doesn't spam the API.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadOverview = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!silent) setOverviewLoading(true);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const data = await fetchDashboardOverview(token, signal);
        setOverview(data);
        setDbUnavailable(false);
        setError(null);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof DashboardApiError && err.status === 503) {
          setDbUnavailable(true);
        }
        setError(err instanceof Error ? err.message : "Could not load your dashboard.");
      } finally {
        if (!silent && !signal?.aborted) setOverviewLoading(false);
      }
    },
    [getAccessToken],
  );

  const loadProjects = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!silent) setProjectsLoading(true);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const data = await fetchDashboardProjects(
          token,
          { search, provider, status, sort, page, pageSize: PAGE_SIZE },
          signal,
        );
        setProjects(data);
        setDbUnavailable(false);
        setError(null);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof DashboardApiError && err.status === 503) {
          setDbUnavailable(true);
        }
        setError(err instanceof Error ? err.message : "Could not load your projects.");
      } finally {
        if (!silent && !signal?.aborted) setProjectsLoading(false);
      }
    },
    [getAccessToken, page, provider, search, sort, status],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadOverview(controller.signal);
    return () => controller.abort();
  }, [loadOverview]);

  useEffect(() => {
    const controller = new AbortController();
    void loadProjects(controller.signal);
    return () => controller.abort();
  }, [loadProjects]);

  // Poll gently ONLY while the user has an active in-progress deployment.
  const hasInProgress = (overview?.inProgressDeployments ?? 0) > 0;
  useEffect(() => {
    if (!hasInProgress || dbUnavailable) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void loadOverview(controller.signal, true);
      void loadProjects(controller.signal, true);
    }, POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [dbUnavailable, hasInProgress, loadOverview, loadProjects]);

  if (!user) return null;

  const hasActiveFilters = Boolean(searchInput.trim() || provider || status || sort !== "newest");
  const clearFilters = () => {
    setSearchInput("");
    setSearch("");
    setProvider("");
    setStatus("");
    setSort("newest");
    setPage(1);
  };

  const handleLogout = async () => {
    await signOut();
    navigate("/", { replace: true });
  };

  const handleRetry = () => {
    setError(null);
    void loadOverview();
    void loadProjects();
  };

  return (
    <main className="mx-auto flex w-full max-w-[1240px] flex-1 flex-col gap-6 px-5 py-8 sm:px-8">
      {/* Welcome header */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-line bg-surface-1 p-6 sm:p-7">
        <div className="flex min-w-0 items-center gap-4">
          <Avatar user={user} size="lg" />
          <div className="min-w-0">
            <p className="font-mono text-[11px] tracking-[0.12em] text-muted uppercase">
              Personal Dashboard
            </p>
            <h1 className="mt-1 truncate text-2xl font-medium tracking-tight text-text sm:text-3xl">
              Welcome, {user.name}
            </h1>
            {user.email && (
              <p className="mt-0.5 truncate font-mono text-sm text-muted">{user.email}</p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Link
            to="/"
            className="inline-flex h-10 items-center justify-center gap-2 rounded-full bg-accent px-5 text-sm font-medium text-ink transition-colors hover:bg-text"
          >
            <Icon name="plus" size={15} />
            <span>New Deployment</span>
          </Link>
          <Button onClick={handleLogout}>Logout</Button>
        </div>
      </section>

      {/* Error / DB not configured banner */}
      {error && (
        <div
          role="alert"
          className={`flex flex-wrap items-center justify-between gap-3 rounded-row border px-4 py-3 text-sm ${
            dbUnavailable
              ? "border-warn-line bg-warn-bg text-warn-text"
              : "border-bad-line bg-bad-bg text-bad-text"
          }`}
        >
          <span>
            {dbUnavailable
              ? `${error} Complete the Phase 2 database setup and restart the server.`
              : error}
          </span>
          <Button onClick={handleRetry} className="h-8 px-3 text-xs">
            Retry
          </Button>
        </div>
      )}

      {/* Real statistics grid */}
      <section aria-label="Deployment statistics" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <StatCard label="Total projects" value={overview?.totalProjects} loading={overviewLoading} />
        <StatCard
          label="Live deployments"
          value={overview?.liveDeployments}
          loading={overviewLoading}
          tone="ok"
        />
        <StatCard
          label="In progress"
          value={overview?.inProgressDeployments}
          loading={overviewLoading}
          tone="warn"
        />
        <StatCard
          label="Failed"
          value={overview?.failedDeployments}
          loading={overviewLoading}
          tone="bad"
        />
        <Card className="p-5">
          <p className="font-mono text-[11px] tracking-[0.1em] text-muted uppercase">
            Platforms used
          </p>
          {overviewLoading ? (
            <div className="mt-3 h-7 w-28 animate-pulse rounded-row bg-surface-2" />
          ) : overview && overview.providersUsed.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {overview.providersUsed.map((item) => (
                <ProviderBadge key={item} provider={item} />
              ))}
            </div>
          ) : (
            <p className="mt-3 text-sm text-dim">None yet</p>
          )}
        </Card>
      </section>

      {/* Main content */}
      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        {/* My Projects */}
        <Card className="min-w-0 p-5 sm:p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-lg font-medium tracking-tight text-text">My Projects</h2>
              <p className="mt-0.5 text-xs text-muted">
                Shows last-known deployment status recorded by OneClick Deploy — not a live uptime check.
              </p>
            </div>
            {projects && (
              <span className="font-mono text-xs text-muted">
                {projects.total} project{projects.total === 1 ? "" : "s"}
              </span>
            )}
          </div>

          {/* Search, filter, and sorting controls */}
          <div className="mt-5 grid gap-2.5 sm:grid-cols-2 xl:grid-cols-[1fr_auto_auto_auto_auto]">
            <label className="sr-only" htmlFor="project-search">
              Search projects by name
            </label>
            <input
              id="project-search"
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search projects…"
              className="h-10 min-w-0 rounded-row border border-line bg-surface-2 px-3.5 text-sm text-text placeholder:text-dim focus:border-accent"
            />

            <label className="sr-only" htmlFor="provider-filter">
              Filter by hosting provider
            </label>
            <select
              id="provider-filter"
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value as Provider | "");
                setPage(1);
              }}
              className="h-10 rounded-row border border-line bg-surface-2 px-3 text-sm text-text focus:border-accent"
            >
              {PROVIDER_OPTIONS.map((opt) => (
                <option key={opt.value || "all"} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <label className="sr-only" htmlFor="status-filter">
              Filter by deployment status
            </label>
            <select
              id="status-filter"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as NormalizedStatus | "");
                setPage(1);
              }}
              className="h-10 rounded-row border border-line bg-surface-2 px-3 text-sm text-text focus:border-accent"
            >
              {STATUS_OPTIONS.map((opt) => (
                <option key={opt.value || "all"} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <label className="sr-only" htmlFor="sort-order">
              Sort deployments
            </label>
            <select
              id="sort-order"
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as "newest" | "oldest");
                setPage(1);
              }}
              className="h-10 rounded-row border border-line bg-surface-2 px-3 text-sm text-text focus:border-accent"
            >
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
            </select>

            {hasActiveFilters && (
              <Button onClick={clearFilters} className="h-10 px-3.5 text-xs">
                Clear
              </Button>
            )}
          </div>

          {/* Projects list */}
          <div className="mt-5 space-y-3">
            {projectsLoading ? (
              Array.from({ length: 3 }, (_, idx) => (
                <div
                  key={idx}
                  className="h-28 animate-pulse rounded-row border border-line bg-surface-2"
                />
              ))
            ) : !projects || projects.items.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-row border border-dashed border-line-strong bg-surface-2 px-6 py-14 text-center">
                <span className="flex h-12 w-12 items-center justify-center rounded-row border border-line bg-surface-1 text-muted">
                  <Icon name="cube" size={20} />
                </span>
                <p className="mt-4 text-base font-medium text-text">
                  {hasActiveFilters ? "No projects match your filters." : "No deployments yet."}
                </p>
                <p className="mt-1 max-w-sm text-sm text-muted">
                  {hasActiveFilters
                    ? "Try clearing your search or changing the host/status filter."
                    : "Deploy a project from OneClick Deploy and it will appear here automatically."}
                </p>
                {hasActiveFilters ? (
                  <Button onClick={clearFilters} className="mt-5">
                    Clear filters
                  </Button>
                ) : (
                  <Link
                    to="/"
                    className="mt-5 inline-flex h-10 items-center justify-center gap-2 rounded-full border border-line-strong bg-surface-1 px-4 text-sm font-medium text-text transition-colors hover:border-accent"
                  >
                    <span>Go to New Deployment</span>
                    <Icon name="arrow" size={15} />
                  </Link>
                )}
              </div>
            ) : (
              projects.items.map((item) => <ProjectCard key={item.id} project={item} />)
            )}
          </div>

          {/* Pagination */}
          {projects && projects.totalPages > 1 && (
            <div className="mt-5 flex items-center justify-between border-t border-line pt-4 text-sm">
              <span className="font-mono text-xs text-muted">
                Page {projects.page} of {projects.totalPages}
              </span>
              <div className="flex gap-2">
                <Button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={projects.page <= 1}
                  className="h-9 px-3.5 text-xs"
                >
                  Previous
                </Button>
                <Button
                  onClick={() => setPage((p) => Math.min(projects.totalPages, p + 1))}
                  disabled={projects.page >= projects.totalPages}
                  className="h-9 px-3.5 text-xs"
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </Card>

        {/* Recent deployments */}
        <Card className="h-fit p-5 sm:p-6">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="text-lg font-medium tracking-tight text-text">Recent deploys</h2>
            {hasInProgress && (
              <span className="font-mono text-[11px] text-warn-text">Updating…</span>
            )}
          </div>

          {overviewLoading ? (
            <div className="mt-4 space-y-2.5">
              {Array.from({ length: 4 }, (_, idx) => (
                <div key={idx} className="h-14 animate-pulse rounded-row bg-surface-2" />
              ))}
            </div>
          ) : !overview || overview.recentDeployments.length === 0 ? (
            <p className="mt-4 rounded-row border border-dashed border-line bg-surface-2 px-4 py-8 text-center text-sm text-muted">
              No deployment activity yet.
            </p>
          ) : (
            <ul className="mt-4 space-y-2.5">
              {overview.recentDeployments.map((item) => (
                <li key={item.id}>
                  <Link
                    to={`/dashboard/projects/${encodeURIComponent(item.projectId)}`}
                    className="flex flex-col gap-1.5 rounded-row border border-line bg-surface-2 px-3.5 py-2.5 transition-colors hover:border-line-strong"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-text">
                        {item.projectName}
                      </span>
                      <StatusBadge status={item.status} />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <ProviderBadge provider={item.provider} />
                      <span className="font-mono text-[11px] text-muted">
                        {formatTimestamp(item.createdAt)}
                      </span>
                    </div>
                    {item.errorSummary && (
                      <p className="truncate text-xs text-bad-text">{item.errorSummary}</p>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </main>
  );
}

function StatCard({
  label,
  value,
  loading,
  tone,
}: {
  label: string;
  value: number | undefined;
  loading: boolean;
  tone?: "ok" | "warn" | "bad";
}) {
  const valueClass =
    tone === "ok"
      ? "text-accent"
      : tone === "warn"
        ? "text-warn-text"
        : tone === "bad"
          ? "text-bad-text"
          : "text-text";

  return (
    <Card className="p-5">
      <p className="font-mono text-[11px] tracking-[0.1em] text-muted uppercase">{label}</p>
      {loading ? (
        <div className="mt-2 h-9 w-16 animate-pulse rounded-row bg-surface-2" />
      ) : (
        <p className={`mt-2 font-mono text-3xl font-medium tracking-tight ${valueClass}`}>
          {value ?? 0}
        </p>
      )}
    </Card>
  );
}

function ProjectCard({ project }: { project: ProjectListItem }) {
  const components = [project.components.frontend, project.components.backend].filter(
    (c): c is ComponentDeploymentRecord => c !== null,
  );

  return (
    <article className="rounded-row border border-line bg-surface-2 p-4 transition-colors hover:border-line-strong">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-base font-medium text-text">{project.name}</h3>
            <span className="rounded-full border border-line bg-surface-1 px-2 py-0.5 font-mono text-[11px] text-muted">
              {projectTypeLabel(project.projectType)}
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted">
            {project.framework && <span>{project.framework}</span>}
            {project.framework && <span aria-hidden="true">·</span>}
            <span className="font-mono">{formatTimestamp(project.latestDeploymentAt ?? project.updatedAt)}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {project.providers.map((p) => (
            <ProviderBadge key={p} provider={p} />
          ))}
          <StatusBadge status={project.overallStatus} />
        </div>
      </div>

      {/* Component rows (frontend + backend kept distinct for full-stack apps) */}
      {components.length > 0 && (
        <div className="mt-4 space-y-2 border-t border-line pt-3">
          {components.map((component) => {
            const url = safeExternalUrl(component.liveUrl);
            return (
              <div
                key={component.id}
                className="flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="w-16 shrink-0 font-mono text-xs text-muted capitalize">
                    {component.componentType}
                  </span>
                  <ProviderBadge provider={component.provider} />
                  <StatusBadge status={component.status} />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {url ? (
                    <>
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="truncate font-mono text-xs text-text underline underline-offset-4 transition-colors hover:text-accent"
                      >
                        {displayHost(url)}
                      </a>
                      <CopyButton text={url} label="Copy URL" className="h-7 px-2.5 text-xs" />
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex h-7 items-center gap-1 rounded-full border border-line bg-surface-1 px-2.5 text-xs text-text transition-colors hover:border-accent"
                      >
                        <span>Open Website</span>
                        <Icon name="arrowUpRight" size={12} />
                      </a>
                    </>
                  ) : component.errorSummary ? (
                    <span className="max-w-[260px] truncate text-xs text-bad-text">
                      {component.errorSummary}
                    </span>
                  ) : (
                    <span className="text-xs text-dim">No live URL yet</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-4 flex justify-end border-t border-line pt-3">
        <Link
          to={`/dashboard/projects/${encodeURIComponent(project.id)}`}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line-strong bg-surface-1 px-3.5 text-xs font-medium text-text transition-colors hover:border-accent"
        >
          <span>View Details</span>
          <Icon name="arrow" size={13} />
        </Link>
      </div>
    </article>
  );
}
