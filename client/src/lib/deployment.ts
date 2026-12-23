import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DeployEvent,
  DeploySummary,
  Deployment,
  Diagnosis,
  FriendlyStage,
  FriendlyStageName,
  LogLine,
} from "../../../shared/plan";

// Deploying takes minutes, so the POST only returns an id and the real progress
// arrives on an event stream (Server-Sent Events). The stream always starts
// from the beginning of the saved record, so reopening it after a page refresh
// rebuilds exactly the same screen. The id lives in the URL for that reason.

export type ServiceDeploy = {
  role: DeployEvent["role"];
  platform: DeployEvent["platform"];
  status: "running" | "live" | "failed" | "skipped";
  stage: FriendlyStageName | null; // The beginner-friendly step, from the log.
  message: string; // What that step is doing, in plain words.
  detail: string; // The latest platform event, such as "Waking the service up".
  waking: boolean;
  url?: string;
  logs: LogLine[];
  // When each friendly step began, by this browser's clock. Empty for steps
  // replayed from a saved record, because their real times aren't stored.
  stageTimes: Partial<Record<FriendlyStageName, number>>;
  diagnosis?: Diagnosis;
  summary?: DeploySummary;
};

export type DeploymentState = {
  phase: "idle" | "starting" | "running" | "live" | "failed";
  deploymentId: string | null;
  projectName: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  services: ServiceDeploy[];
  error: string | null;
};

const EMPTY: DeploymentState = { phase: "idle", deploymentId: null, projectName: null, startedAt: null, finishedAt: null, services: [], error: null };
const MAX_LOG_LINES = 2_000;
const URL_PARAM = "deployment";

function newService(role: ServiceDeploy["role"], platform: ServiceDeploy["platform"]): ServiceDeploy {
  return { role, platform, status: "running", stage: null, message: "", detail: "", waking: false, logs: [], stageTimes: {} };
}

/** Applies a change to one service, creating it the first time it is mentioned. */
function updateService(
  state: DeploymentState,
  role: ServiceDeploy["role"],
  platform: ServiceDeploy["platform"],
  change: (service: ServiceDeploy) => Partial<ServiceDeploy>,
): DeploymentState {
  const services = [...state.services];
  const index = services.findIndex((service) => service.role === role);
  const current = index === -1 ? newService(role, platform) : services[index];
  const next = { ...current, ...change(current) };
  if (index === -1) services.push(next);
  else services[index] = next;
  return { ...state, phase: state.phase === "starting" ? "running" : state.phase, services };
}

function statusOf(event: DeployEvent): ServiceDeploy["status"] {
  if (event.status === "failed") return "failed";
  if (event.status === "skipped") return "skipped";
  if (event.stage === "live" && event.status === "done") return "live";
  return "running";
}

// --- Keeping the id in the address bar, so a refresh can find it again ------

export function deploymentIdFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get(URL_PARAM);
}

function setUrlDeployment(id: string | null) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set(URL_PARAM, id);
  else url.searchParams.delete(URL_PARAM);
  window.history.replaceState(null, "", url);
}

// Used when a stage or diagnosis arrives before the service's first event.
const platformOf = (state: DeploymentState, role: ServiceDeploy["role"]) =>
  state.services.find((service) => service.role === role)?.platform ?? (role === "frontend" ? "vercel" : "render");

const parse = <T,>(message: Event) => JSON.parse((message as MessageEvent).data) as T;

export function useDeployment(projectId: string | null) {
  const [state, setState] = useState<DeploymentState>(EMPTY);
  const sourceRef = useRef<EventSource | null>(null);
  const finishedRef = useRef(false);

  const closeStream = useCallback(() => {
    sourceRef.current?.close();
    sourceRef.current = null;
  }, []);

  // Don't leave a stream open when the page moves on.
  useEffect(() => closeStream, [closeStream]);

  /** Opens the stream for a deployment. Everything saved so far is replayed first. */
  const listen = useCallback(
    (deploymentId: string, record: Pick<Deployment, "startedAt" | "finishedAt"> & { projectName?: string }, replaying = false) => {
      closeStream();
      // The saved part of a record arrives in one burst right after connecting.
      const replayUntil = replaying ? Date.now() + 1_500 : 0;
      finishedRef.current = false;
      setState({
        ...EMPTY,
        phase: "running",
        deploymentId,
        projectName: record.projectName ?? null,
        startedAt: Date.parse(record.startedAt),
        finishedAt: record.finishedAt ? Date.parse(record.finishedAt) : null,
      });

      const source = new EventSource(`/api/deployments/${deploymentId}/stream`);
      sourceRef.current = source;

      source.addEventListener("deploy_event", (message) => {
        const event = parse<DeployEvent>(message);
        setState((current) =>
          updateService(current, event.role, event.platform, (service) => ({
            status: statusOf(event),
            detail: event.detail,
            waking: event.stage === "waking" ? true : event.stage === "live" ? false : service.waking,
            url: event.url ?? service.url,
          })),
        );
      });

      source.addEventListener("stage", (message) => {
        const stage = parse<FriendlyStage>(message);
        setState((current) => {
          return updateService(current, stage.service, platformOf(current, stage.service), (service) => ({
            stage: stage.stage,
            message: stage.message,
            stageTimes:
              Date.now() < replayUntil || service.stageTimes[stage.stage]
                ? service.stageTimes
                : { ...service.stageTimes, [stage.stage]: Date.now() },
          }));
        });
      });

      source.addEventListener("log", (message) => {
        const { line } = parse<{ service: LogLine["service"]; line: LogLine }>(message);
        setState((current) =>
          updateService(current, line.service, line.platform, (service) => ({
            logs: [...service.logs, line].slice(-MAX_LOG_LINES),
          })),
        );
      });

      source.addEventListener("diagnosis", (message) => {
        const diagnosis = parse<Diagnosis>(message);
        setState((current) => {
          return updateService(current, diagnosis.service, platformOf(current, diagnosis.service), () => ({ diagnosis, status: "failed" }));
        });
      });

      source.addEventListener("summary", (message) => {
        const summary = parse<DeploySummary>(message);
        setState((current) =>
          updateService(current, summary.service, summary.platform, (service) => ({ summary, url: summary.url ?? service.url })),
        );
      });

      source.addEventListener("deploy_done", (message) => {
        const data = parse<{ status: "live" | "failed"; error: { message: string } | null }>(message);
        finishedRef.current = true;
        setState((current) => ({
          ...current,
          phase: data.status,
          finishedAt: current.finishedAt ?? Date.now(),
          error: data.error?.message ?? null,
        }));
        closeStream();
      });

      // The browser fires this for a dropped connection too, so only treat it
      // as a failure when the deployment hadn't finished.
      source.addEventListener("error", () => {
        if (finishedRef.current) return;
        closeStream();
        setState((current) => ({
          ...current,
          phase: "failed",
          error: "The connection to the server dropped. Refresh the page to keep following this deploy.",
        }));
      });
    },
    [closeStream],
  );

  /** Reloads a deployment from its saved record, for example after a refresh. */
  const resume = useCallback(
    async (deploymentId: string) => {
      setState({ ...EMPTY, phase: "starting", deploymentId });
      try {
        const response = await fetch(`/api/deployments/${encodeURIComponent(deploymentId)}`);
        if (!response.ok) throw new Error("not found");
        setUrlDeployment(deploymentId);
        listen(deploymentId, (await response.json()) as Deployment, true);
      } catch {
        setUrlDeployment(null);
        setState(EMPTY);
      }
    },
    [listen],
  );

  const start = useCallback(async (env: Record<string, string> = {}) => {
    if (!projectId) return;
    setState({ ...EMPTY, phase: "starting" });

    try {
      const response = await fetch(`/api/projects/${projectId}/deploy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ env }),
      });
      const data = (await response.json()) as { deploymentId?: string; error?: string };

      if (!response.ok || !data.deploymentId) {
        setState({ ...EMPTY, phase: "failed", error: data.error ?? "We couldn't start the deployment." });
        return;
      }
      setUrlDeployment(data.deploymentId);
      listen(data.deploymentId, { startedAt: new Date().toISOString() });
    } catch {
      setState({ ...EMPTY, phase: "failed", error: "We couldn't reach the server to start the deployment." });
    }
  }, [projectId, listen]);

  const reset = useCallback(() => {
    closeStream();
    setUrlDeployment(null);
    setState(EMPTY);
  }, [closeStream]);

  return { deployment: state, start, resume, reset };
}

export type DeploymentHistoryItem = {
  id: string;
  projectId: string;
  projectName: string;
  status: Deployment["status"];
  startedAt: string;
  finishedAt?: string;
  services: Array<{ role: DeployEvent["role"]; platform: DeployEvent["platform"]; url?: string }>;
  error?: { message: string };
};

export function useDeploymentHistory() {
  const [items, setItems] = useState<DeploymentHistoryItem[]>([]);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/deployments");
      if (!response.ok) return;
      const data = (await response.json()) as { deployments?: DeploymentHistoryItem[] };
      if (Array.isArray(data.deployments)) setItems(data.deployments);
    } catch {
      // History is optional; ignore offline/network errors.
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { items, refresh };
}
