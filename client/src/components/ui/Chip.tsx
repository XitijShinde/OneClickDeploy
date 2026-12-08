import type { ReactNode } from "react";

// Colour carries meaning everywhere: lime is OK or live, amber a warning,
// coral a blocker or error.
const TONES = {
  ok: "bg-ok-tint text-accent",
  warn: "bg-warn-bg text-warn-text",
  bad: "bg-bad-bg text-bad-text",
  neutral: "border border-line text-muted",
  ink: "bg-ink text-accent",
} as const;

export type ChipTone = keyof typeof TONES;

export function Chip({ tone = "neutral", children, mono = false, className = "" }: { tone?: ChipTone; children: ReactNode; mono?: boolean; className?: string }) {
  return (
    <span
      className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap ${mono ? "font-mono" : ""} ${TONES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function LiveDot({ tone = "ok" }: { tone?: "ok" | "bad" | "warn" }) {
  const colour = tone === "ok" ? "bg-accent" : tone === "warn" ? "bg-warn" : "bg-bad";
  return <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${colour} ${tone === "ok" ? "animate-pulse-dot" : ""}`} />;
}
