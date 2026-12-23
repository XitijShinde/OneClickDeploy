import type { NormalizedStatus, Provider } from "../lib/dashboard";
import { Chip, LiveDot, type ChipTone } from "./ui";

const STATUS_META: Record<NormalizedStatus, { label: string; tone: ChipTone; dot?: "ok" | "warn" | "bad" }> = {
  queued: { label: "Queued", tone: "neutral" },
  building: { label: "Building", tone: "warn", dot: "warn" },
  deploying: { label: "Deploying", tone: "warn", dot: "warn" },
  live: { label: "Live", tone: "ok", dot: "ok" },
  failed: { label: "Failed", tone: "bad", dot: "bad" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

export function StatusBadge({ status }: { status: NormalizedStatus }) {
  const meta = STATUS_META[status] ?? STATUS_META.queued;
  return (
    <Chip tone={meta.tone}>
      {meta.dot && <LiveDot tone={meta.dot} />}
      <span>{meta.label}</span>
    </Chip>
  );
}

export function ProviderBadge({ provider }: { provider: Provider }) {
  return (
    <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-2.5 text-xs font-medium text-text">
      {provider === "vercel" ? (
        <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <path d="M6 1L11.5 10.5H0.5L6 1Z" />
        </svg>
      ) : (
        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <rect x="1.5" y="1.5" width="9" height="9" rx="2" />
          <circle cx="6" cy="6" r="1.5" fill="currentColor" stroke="none" />
        </svg>
      )}
      <span>{provider === "vercel" ? "Vercel" : "Render"}</span>
    </span>
  );
}

export function safeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function displayHost(raw: string): string {
  return raw.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

export function formatTimestamp(raw: string | null | undefined): string {
  if (!raw) return "—";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function projectTypeLabel(type: "frontend" | "backend" | "fullstack"): string {
  if (type === "fullstack") return "Full-stack";
  if (type === "backend") return "Backend";
  return "Frontend";
}
