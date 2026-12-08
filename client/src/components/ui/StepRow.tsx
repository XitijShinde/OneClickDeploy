import type { ReactNode } from "react";
import { Icon } from "./Icon";

export type StepState = "done" | "active" | "pending" | "failed";

export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className="inline-block animate-spin rounded-full border-[1.5px] border-line-strong border-t-accent"
    />
  );
}

export function StepMark({ state }: { state: StepState }) {
  if (state === "done") {
    return (
      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-text text-ink">
        <Icon name="check" size={13} />
      </span>
    );
  }
  if (state === "failed") {
    return (
      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-bad-bg text-bad-text">
        <Icon name="x" size={12} />
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="flex h-6 w-6 items-center justify-center">
        <Spinner size={22} />
      </span>
    );
  }
  return <span className="h-6 w-6 rounded-full border border-dashed border-line-strong" />;
}

// One line of a progress list. Rows rise in as they appear.
export function StepRow({ state, label, aside }: { state: StepState; label: ReactNode; aside?: ReactNode }) {
  const text = state === "pending" ? "text-dim" : state === "failed" ? "text-bad-text" : "text-text";
  return (
    <li
      className={`flex animate-rise items-center gap-3.5 rounded-row px-3.5 py-3 ${state === "active" ? "bg-surface-2" : ""}`}
    >
      <StepMark state={state} />
      <span className={`min-w-0 flex-1 text-[15px] ${text}`}>{label}</span>
      {aside && <span className={`max-w-[45%] truncate font-mono text-xs ${state === "active" ? "text-accent" : "text-muted"}`}>{aside}</span>}
    </li>
  );
}
