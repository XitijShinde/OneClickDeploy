import type { Plan } from "../../shared/plan.js";
import { redactSecrets } from "../analyzer/redact.js";

export const NORMALIZED_STATUSES = [
  "queued",
  "building",
  "deploying",
  "live",
  "failed",
  "cancelled",
] as const;

export type NormalizedStatus = (typeof NORMALIZED_STATUSES)[number];
export type EffectiveStatus = NormalizedStatus | "deleted";
export type DeletionOrigin = "oneclick" | "external" | "unknown";
export type HistoricalOutcome =
  | "previously_live"
  | "previously_failed"
  | "previously_cancelled"
  | "unfinished";
export type Provider = "vercel" | "render";
export type ComponentType = "frontend" | "backend";
export type DashboardProjectType = "frontend" | "backend" | "fullstack";

export function isComponentDeleted(
  component: { provider: Provider; providerDeletedAt?: string | null },
  project?: { providerState?: string | null },
): boolean {
  if (Boolean(component.providerDeletedAt)) return true;
  // Project-level Vercel deletion never marks a surviving Render backend deleted.
  return component.provider === "vercel" && project?.providerState === "deleted";
}

export function getHistoricalOutcome(status: NormalizedStatus): HistoricalOutcome {
  if (status === "live") return "previously_live";
  if (status === "failed") return "previously_failed";
  if (status === "cancelled") return "previously_cancelled";
  return "unfinished";
}

export function getEffectiveComponentStatus(
  component: { provider: Provider; status: NormalizedStatus; providerDeletedAt?: string | null },
  project?: { providerState?: string | null },
): EffectiveStatus {
  if (isComponentDeleted(component, project)) return "deleted";
  return component.status;
}

export function isProjectFullyDeleted(
  project: { providerState?: string | null },
  latestComponents: Array<{ provider: Provider; providerDeletedAt?: string | null }>,
): boolean {
  if (latestComponents.length === 0) return project.providerState === "deleted";
  return latestComponents.every((component) => isComponentDeleted(component, project));
}

export function isProjectPartiallyDeleted(
  project: { providerState?: string | null },
  latestComponents: Array<{ provider: Provider; providerDeletedAt?: string | null }>,
): boolean {
  if (latestComponents.length < 2) return false;
  const deletedCount = latestComponents.filter((c) => isComponentDeleted(c, project)).length;
  return deletedCount > 0 && deletedCount < latestComponents.length;
}

/**
 * Computes effective project status from its provider availability and latest
 * components. Provider deletion takes precedence over historical "live" for
 * deleted components, while surviving components (e.g. a Render backend after
 * a Vercel frontend is deleted) keep their real status.
 */
export function aggregateEffectiveProjectStatus(
  project: { providerState?: string | null },
  latestComponents: Array<{ provider: Provider; status: NormalizedStatus; providerDeletedAt?: string | null }>,
): EffectiveStatus {
  if (isProjectFullyDeleted(project, latestComponents)) return "deleted";
  const surviving = latestComponents.filter((c) => !isComponentDeleted(c, project));
  return aggregateProjectStatus(surviving);
}

/**
 * Determines whether a Vercel deletion was initiated through OneClick Deploy or
 * detected externally, based solely on sanitized audit records. Returns
 * "unknown" when no reliable audit entry exists.
 */
export function inferDeletionOrigin(
  operations: Array<{ operation: string; status: string; detail?: string | null; createdAt?: string }>,
): DeletionOrigin {
  const sorted = [...operations].sort(
    (a, b) => (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0),
  );
  for (const op of sorted) {
    if (op.status !== "succeeded") continue;
    const detail = (op.detail ?? "").toLowerCase();
    if (op.operation === "delete_provider") {
      if (
        detail.includes("already absent") ||
        detail.includes("already deleted") ||
        detail.includes("before deletion")
      ) {
        return "external";
      }
      return "oneclick";
    }
    if (
      op.operation === "sync" &&
      (detail.includes("removed on vercel") ||
        detail.includes("deleted on vercel") ||
        detail.includes("no longer present"))
    ) {
      return "external";
    }
  }
  return "unknown";
}

export const TERMINAL_STATUSES: ReadonlySet<NormalizedStatus> = new Set([
  "live",
  "failed",
  "cancelled",
]);

export const IN_PROGRESS_STATUSES: ReadonlySet<NormalizedStatus> = new Set([
  "queued",
  "building",
  "deploying",
]);

const STATUS_RANK: Record<NormalizedStatus, number> = {
  queued: 0,
  building: 1,
  deploying: 2,
  live: 3,
  failed: 3,
  cancelled: 3,
};

export function isTerminalStatus(status: NormalizedStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Prevents older or out-of-order updates from overwriting newer progress or
 * terminal statuses (live, failed, cancelled). Allows metadata updates when
 * the status stays identical.
 */
export function canTransitionStatus(
  current: NormalizedStatus,
  next: NormalizedStatus,
): boolean {
  if (current === next) return true;
  if (isTerminalStatus(current)) return false;
  return STATUS_RANK[next] > STATUS_RANK[current];
}

export function mapVercelStatus(raw: string | null | undefined): NormalizedStatus {
  switch ((raw ?? "").toUpperCase()) {
    case "BUILDING":
      return "building";
    case "READY":
    case "LIVE":
      return "live";
    case "CANCELED":
    case "CANCELLING":
    case "CANCELLED":
      return "cancelled";
    case "ERROR":
    case "FAILED":
      return "failed";
    case "QUEUED":
    case "INITIALIZING":
    case "PUSHING":
    default:
      return "queued";
  }
}

export function mapRenderStatus(raw: string | null | undefined): NormalizedStatus {
  switch ((raw ?? "").toLowerCase()) {
    case "building":
    case "build_in_progress":
      return "building";
    case "starting":
    case "waking":
    case "deploying":
    case "pre_deploy_in_progress":
    case "update_in_progress":
      return "deploying";
    case "live":
      return "live";
    case "canceled":
    case "cancelled":
    case "deactivated":
      return "cancelled";
    case "failed":
    case "build_failed":
    case "update_failed":
    case "pre_deploy_failed":
      return "failed";
    case "created":
    case "queued":
    case "pushing":
    default:
      return "queued";
  }
}

/**
 * Computes overall project status from its latest component deployments.
 * Never marks a full-stack project as "live" if a required component failed,
 * was cancelled, or is still in progress.
 */
export function aggregateProjectStatus(
  components: Array<{ status: NormalizedStatus }>,
): NormalizedStatus {
  if (components.length === 0) return "queued";
  if (components.some((item) => item.status === "failed")) return "failed";
  if (components.some((item) => item.status === "cancelled")) return "cancelled";
  if (components.some((item) => item.status === "deploying")) return "deploying";
  if (components.some((item) => item.status === "building")) return "building";
  if (components.some((item) => item.status === "queued")) return "queued";
  return "live";
}

export function inferProjectType(
  services: Array<{ role: string; platform: string }>,
): DashboardProjectType {
  const hasFrontend = services.some((s) => s.role === "frontend" && s.platform === "vercel");
  const hasBackend = services.some((s) => s.role === "backend" && s.platform === "render");
  if (hasFrontend && hasBackend) return "fullstack";
  if (hasBackend) return "backend";
  return "frontend";
}

export function inferFramework(plan: Pick<Plan, "projectType" | "explanation">): string | null {
  const stackItems = (plan.explanation?.stack ?? []).flatMap((group) => group.items);
  if (stackItems.length > 0) {
    return stackItems.slice(0, 2).join(" / ").slice(0, 100);
  }
  const labels: Record<Plan["projectType"], string> = {
    "static-html": "Static HTML",
    "react-vite": "React (Vite)",
    "vite-spa": "Vite SPA",
    "react-cra": "React (CRA)",
    nextjs: "Next.js",
    "node-backend": "Node.js",
    "python-backend": "Python",
    fullstack: "Full-stack",
    unknown: "Unknown",
  };
  return labels[plan.projectType] ?? null;
}

/**
 * Strips secrets, tokens, URL credentials, and supplied env var values before
 * storing or returning an error summary or log line.
 */
export function sanitizeSensitiveText(
  raw: string,
  extraSecrets: string[] = [],
  maxLength = 300,
): string {
  let text = redactSecrets(raw);

  // Strip basic-auth credentials embedded inside URLs.
  text = text.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@");

  // Strip Bearer tokens and common secret query parameters.
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  text = text.replace(
    /([?&](?:token|access_token|refresh_token|api_?key|key|secret|password|auth)=)[^&\s]+/gi,
    "$1[REDACTED]",
  );

  // Mask user-supplied env var values (longest first to avoid partial leaks).
  const secrets = extraSecrets
    .filter((value) => typeof value === "string" && value.trim().length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    text = text.split(secret).join("[REDACTED]");
  }

  return text.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function sanitizeErrorSummary(raw: string, extraSecrets: string[] = []): string {
  return sanitizeSensitiveText(raw, extraSecrets, 300) || "Deployment failed.";
}

export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().slice(0, 500);
  } catch {
    return null;
  }
}
