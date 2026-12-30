import type { Analysis } from "./analysis";
import type { DeploymentState } from "./deployment";

// The page's one state machine: upload -> analyzing -> results -> deploying -> live.
// The screen is worked out from the two streams' state rather than stored
// separately, so it can never disagree with what the server said.

export type Screen = "upload" | "analyzing" | "results" | "deploying" | "live";

export function screenOf(analysis: Analysis, deployment: DeploymentState): Screen {
  if (deployment.phase === "live") return "live";
  // The server is still checking the request, so nothing is deploying yet. If it
  // says no, the user is still beside the button and the reason.
  const onlyAsked = deployment.phase === "starting" && deployment.deploymentId === null;
  if (deployment.phase !== "idle" && !(onlyAsked && analysis.phase === "done")) return "deploying";
  if (analysis.phase === "uploading" || analysis.phase === "streaming" || analysis.phase === "error") return "analyzing";
  if (analysis.phase === "done") return "results";
  return "upload";
}

// The Stepper's position for each screen.
export const JOURNEY_STEP: Record<Screen, number> = { upload: 0, analyzing: 1, results: 1, deploying: 2, live: 3 };

export function formatSeconds(total: number): string {
  const seconds = Math.max(0, Math.round(total));
  return seconds >= 60 ? `${Math.floor(seconds / 60)} m ${seconds % 60} s` : `${seconds} s`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}
