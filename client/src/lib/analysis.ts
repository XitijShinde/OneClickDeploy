import { useCallback, useRef, useState } from "react";
import type { Plan, Readiness } from "../../../shared/plan";

// All the talking to the server lives here: upload the zip, then listen to the
// stream. The components only read the state this hook returns.

const MAX_BYTES = 100 * 1024 * 1024;
const OFFLINE = "The server can't be reached. Start it with npm run dev, then try again.";
const PENDING_PROJECT_KEY = "ocd_project_id";

export function savedProjectId(): string | null {
  try {
    return window.sessionStorage.getItem(PENDING_PROJECT_KEY);
  } catch {
    return null;
  }
}

export function setSavedProjectId(id: string | null) {
  try {
    if (id) window.sessionStorage.setItem(PENDING_PROJECT_KEY, id);
    else window.sessionStorage.removeItem(PENDING_PROJECT_KEY);
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

export type Step = { stage: string; status: "running" | "done"; detail?: string };

export type Phase = "idle" | "uploading" | "streaming" | "done" | "error";

export type Analysis = {
  phase: Phase;
  fileName: string;
  fileSize: number;
  startedAt: number | null;
  finishedAt: number | null;
  steps: Step[];
  summary: string; // Everything received so far, which grows as it arrives.
  summaryDone: boolean;
  readiness: Readiness | null;
  plan: Plan | null;
  error: string | null;
};

const EMPTY: Analysis = {
  phase: "idle",
  fileName: "",
  fileSize: 0,
  startedAt: null,
  finishedAt: null,
  steps: [],
  summary: "",
  summaryDone: false,
  readiness: null,
  plan: null,
  error: null,
};

// One row per stage: "running" is replaced by "done" when it finishes.
function mergeStep(steps: Step[], next: Step): Step[] {
  const index = steps.findIndex((step) => step.stage === next.stage);
  if (index < 0) return [...steps, next];
  const copy = [...steps];
  copy[index] = next;
  return copy;
}

async function uploadZip(file: File, signal: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append("file", file);

  let response: Response;
  try {
    response = await fetch("/api/projects/upload", { method: "POST", body: form, signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(OFFLINE);
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? OFFLINE);
  return data.projectId as string;
}

export function useAnalysis() {
  const [analysis, setAnalysis] = useState<Analysis>(EMPTY);
  const sourceRef = useRef<EventSource | null>(null);
  const projectRef = useRef<string | null>(null);
  // Cancel stops the upload request; the stream is stopped by closing it.
  const uploadRef = useRef<AbortController | null>(null);

  const close = useCallback(() => {
    sourceRef.current?.close();
    sourceRef.current = null;
  }, []);

  const listen = useCallback(
    (projectId: string, silentOnError = false) => {
      close();
      const source = new EventSource(`/api/projects/${projectId}/analyze/stream`);
      sourceRef.current = source;
      let finished = false;

      const read = <T,>(event: Event): T | null => {
        const data = (event as MessageEvent).data;
        return typeof data === "string" ? (JSON.parse(data) as T) : null;
      };

      source.addEventListener("step", (event) => {
        const step = read<Step>(event);
        if (step) setAnalysis((current) => ({ ...current, steps: mergeStep(current.steps, step) }));
      });

      source.addEventListener("explanation_delta", (event) => {
        const delta = read<{ text: string }>(event);
        if (delta) setAnalysis((current) => ({ ...current, summary: current.summary + delta.text }));
      });

      source.addEventListener("readiness", (event) => {
        const readiness = read<Readiness>(event);
        if (readiness) setAnalysis((current) => ({ ...current, readiness }));
      });

      source.addEventListener("plan", (event) => {
        const data = read<{ plan: Plan }>(event);
        if (!data) return;
        finished = true;
        close();
        setAnalysis((current) => ({
          ...current,
          phase: "done",
          finishedAt: Date.now(),
          plan: data.plan,
          readiness: data.plan.readiness ?? current.readiness,
          // A saved analysis may arrive with the text already written.
          summary: current.summary || data.plan.explanation?.plainSummary || "",
          summaryDone: true,
        }));
      });

      // A server-sent event named "error" and a dropped connection both arrive
      // here. Only the server's version carries data.
      source.addEventListener("error", (event) => {
        const sent = read<{ message: string }>(event);
        if (finished) return; // The server closed the stream after the plan, which is normal.
        close();
        if (silentOnError) {
          setSavedProjectId(null);
          projectRef.current = null;
          setAnalysis({
            ...EMPTY,
            phase: "idle",
            error: "That uploaded project expired or couldn't be restored. Upload the zip again.",
          });
          return;
        }
        setAnalysis((current) => ({
          ...current,
          phase: "error",
          summaryDone: true,
          error: sent?.message ?? "The connection to the server dropped before the analysis finished.",
        }));
      });
    },
    [close],
  );

  const run = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith(".zip")) {
        setAnalysis({ ...EMPTY, phase: "idle", error: `${file.name} isn't a zip file. Choose a .zip file.` });
        return;
      }
      if (file.size > MAX_BYTES) {
        setAnalysis({
          ...EMPTY,
          phase: "idle",
          error: "This zip is larger than 100 MB. Remove node_modules and build folders, then zip it again.",
        });
        return;
      }

      const controller = new AbortController();
      uploadRef.current?.abort();
      uploadRef.current = controller;
      setAnalysis({ ...EMPTY, phase: "uploading", fileName: file.name, fileSize: file.size, startedAt: Date.now() });
      try {
        const projectId = await uploadZip(file, controller.signal);
        projectRef.current = projectId;
        setSavedProjectId(projectId);
        setAnalysis((current) => ({ ...current, phase: "streaming" }));
        listen(projectId);
      } catch (error) {
        if (controller.signal.aborted) return;
        setAnalysis((current) => ({
          ...current,
          phase: "error",
          error: error instanceof Error ? error.message : "The upload failed. Try again.",
        }));
      }
    },
    [listen],
  );

  // Restores a previously uploaded project after signing in or a refresh. Never auto-deploys.
  const resume = useCallback(
    (projectId: string) => {
      projectRef.current = projectId;
      setAnalysis({ ...EMPTY, phase: "streaming", fileName: "your project", startedAt: Date.now() });
      listen(projectId, true);
    },
    [listen],
  );

  // The zip is already on the server, so a retry just reopens the stream.
  const retry = useCallback(() => {
    const projectId = projectRef.current;
    if (!projectId) {
      setAnalysis(EMPTY);
      return;
    }
    setAnalysis((current) => ({ ...EMPTY, fileName: current.fileName, fileSize: current.fileSize, startedAt: Date.now(), phase: "streaming" }));
    listen(projectId);
  }, [listen]);

  const reset = useCallback(() => {
    uploadRef.current?.abort();
    uploadRef.current = null;
    close();
    projectRef.current = null;
    setSavedProjectId(null);
    setAnalysis(EMPTY);
  }, [close]);

  // Shows a friendly error on the upload screen without clearing other flows.
  const setError = useCallback((message: string) => {
    setSavedProjectId(null);
    setAnalysis({ ...EMPTY, phase: "idle", error: message });
  }, []);

  // The deploy screen needs the id to start a deployment for this upload.
  return { analysis, run, resume, retry, reset, setError, projectId: projectRef.current };
}
