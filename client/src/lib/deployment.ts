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
  historySaved?: boolean;
  persistenceWarning?: string;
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

async function readSseStream(
  response: Response,
  onEvent: (eventName: string, rawData: string) => void,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response stream");

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary !== -1) {
      const separatorLength = buffer.slice(boundary).startsWith("\r\n\r\n") ? 4 : 2;
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + separatorLength);

      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length > 0) onEvent(eventName, dataLines.join("\n"));

      boundary = buffer.search(/\r?\n\r?\n/);
    }
  }
}

export function useDeployment(
  projectId: string | null,
  getAccessToken: () => Promise<string | null> = async () => null,
) {
  const [state, setState] = useState<DeploymentState>(EMPTY);
  const controllerRef = useRef<AbortController | null>(null);
  const finishedRef = useRef(false);

  const closeStream = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  // Don't leave a stream open when the page moves on.
  useEffect(() => closeStream, [closeStream]);

  /** Opens an authenticated SSE stream using fetch() so tokens never appear in URLs. */
  const listen = useCallback(
    async (
      deploymentId: string,
      record: Pick<Deployment, "startedAt" | "finishedAt"> & { projectName?: string },
      token: string,
      replaying = false,
    ) => {
      closeStream();
      // The saved part of a record arrives in one burst right after connecting.
      const replayUntil = replaying ? Date.now() + 1_500 : 0;
      finishedRef.current = false;
      const controller = new AbortController();
      controllerRef.current = controller;

      setState({
        ...EMPTY,
        phase: "running",
        deploymentId,
        projectName: record.projectName ?? null,
        startedAt: Date.parse(record.startedAt),
        finishedAt: record.finishedAt ? Date.parse(record.finishedAt) : null,
      });

      const handleEvent = (eventName: string, rawData: string) => {
        if (eventName === "deploy_event") {
          const event = JSON.parse(rawData) as DeployEvent;
          setState((current) =>
            updateService(current, event.role, event.platform, (service) => ({
              status: statusOf(event),
              detail: event.detail,
              waking: event.stage === "waking" ? true : event.stage === "live" ? false : service.waking,
              url: event.url ?? service.url,
            })),
          );
          return;
        }
        if (eventName === "stage") {
          const stage = JSON.parse(rawData) as FriendlyStage;
          setState((current) =>
            updateService(current, stage.service, platformOf(current, stage.service), (service) => ({
              stage: stage.stage,
              message: stage.message,
              stageTimes:
                Date.now() < replayUntil || service.stageTimes[stage.stage]
                  ? service.stageTimes
                  : { ...service.stageTimes, [stage.stage]: Date.now() },
            })),
          );
          return;
        }
        if (eventName === "log") {
          const { line } = JSON.parse(rawData) as { service: LogLine["service"]; line: LogLine };
          setState((current) =>
            updateService(current, line.service, line.platform, (service) => ({
              logs: [...service.logs, line].slice(-MAX_LOG_LINES),
            })),
          );
          return;
        }
        if (eventName === "diagnosis") {
          const diagnosis = JSON.parse(rawData) as Diagnosis;
          setState((current) =>
            updateService(current, diagnosis.service, platformOf(current, diagnosis.service), () => ({
              diagnosis,
              status: "failed",
            })),
          );
          return;
        }
        if (eventName === "summary") {
          const summary = JSON.parse(rawData) as DeploySummary;
          setState((current) =>
            updateService(current, summary.service, summary.platform, (service) => ({
              summary,
              url: summary.url ?? service.url,
            })),
          );
          return;
        }
        if (eventName === "deploy_done") {
          const data = JSON.parse(rawData) as {
            status: "live" | "failed";
            error: { message: string } | null;
            historySaved?: boolean;
            persistenceWarning?: string;
          };
          finishedRef.current = true;
          setState((current) => ({
            ...current,
            phase: data.status,
            finishedAt: current.finishedAt ?? Date.now(),
            error: data.error?.message ?? null,
            ...(data.historySaved !== undefined ? { historySaved: data.historySaved } : {}),
            ...(data.persistenceWarning ? { persistenceWarning: data.persistenceWarning } : {}),
          }));
          closeStream();
        }
      };

      try {
        const response = await fetch(`/api/deployments/${encodeURIComponent(deploymentId)}/stream`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          setState((current) => ({
            ...current,
            phase: "failed",
            error: body?.error ?? "You don't have access to follow this deployment.",
          }));
          return;
        }

        await readSseStream(response, handleEvent);
        if (!finishedRef.current && !controller.signal.aborted) {
          setState((current) => ({
            ...current,
            phase: "failed",
            error: "The connection to the server dropped. Refresh the page to keep following this deploy.",
          }));
        }
      } catch {
        if (finishedRef.current || controller.signal.aborted) return;
        setState((current) => ({
          ...current,
          phase: "failed",
          error: "The connection to the server dropped. Refresh the page to keep following this deploy.",
        }));
      }
    },
    [closeStream],
  );

  /** Reloads a deployment from its saved record, for example after a refresh. */
  const resume = useCallback(
    async (deploymentId: string) => {
      const token = await getAccessToken();
      if (!token) return;
      setState({ ...EMPTY, phase: "starting", deploymentId });
      try {
        const response = await fetch(`/api/deployments/${encodeURIComponent(deploymentId)}`, {
          headers: { Authorization: `Bearer ${token}` },
          credentials: "same-origin",
        });
        if (!response.ok) throw new Error("not found");
        setUrlDeployment(deploymentId);
        void listen(deploymentId, (await response.json()) as Deployment, token, true);
      } catch {
        setUrlDeployment(null);
        setState(EMPTY);
      }
    },
    [getAccessToken, listen],
  );

  const start = useCallback(
    async (env: Record<string, string> = {}, updateProjectId?: string, siteName?: string) => {
      if (!projectId) return;
      const token = await getAccessToken();
      if (!token) {
        setState({ ...EMPTY, phase: "failed", error: "Please sign in before deploying." });
        return;
      }

      setState({ ...EMPTY, phase: "starting" });

      try {
        const response = await fetch(`/api/projects/${projectId}/deploy`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          credentials: "same-origin",
          body: JSON.stringify({ env, updateProjectId, siteName: siteName || undefined }),
        });
        const data = (await response.json()) as {
          deploymentId?: string;
          error?: string;
          historySaved?: boolean;
          persistenceWarning?: string;
        };

        if (!response.ok || !data.deploymentId) {
          setState({ ...EMPTY, phase: "failed", error: data.error ?? "We couldn't start the deployment." });
          return;
        }
        setUrlDeployment(data.deploymentId);
        void listen(data.deploymentId, { startedAt: new Date().toISOString() }, token);
        if (data.historySaved !== undefined || data.persistenceWarning) {
          setState((current) => ({
            ...current,
            ...(data.historySaved !== undefined ? { historySaved: data.historySaved } : {}),
            ...(data.persistenceWarning ? { persistenceWarning: data.persistenceWarning } : {}),
          }));
        }
      } catch {
        setState({ ...EMPTY, phase: "failed", error: "We couldn't reach the server to start the deployment." });
      }
    },
    [projectId, getAccessToken, listen],
  );

  const reset = useCallback(() => {
    closeStream();
    setUrlDeployment(null);
    setState(EMPTY);
  }, [closeStream]);

  return { deployment: state, start, resume, reset };
}
