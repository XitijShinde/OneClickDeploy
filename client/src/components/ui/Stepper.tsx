import { Icon } from "./Icon";

// Upload, Check, Deploy, Live: where the user is in the whole journey.
export const JOURNEY = ["Upload", "Check", "Deploy", "Live"] as const;

export function Stepper({ current }: { current: number }) {
  return (
    <ol className="flex items-center gap-2 sm:gap-3" aria-label="Progress">
      {JOURNEY.map((label, index) => {
        const state = index < current ? "done" : index === current ? "active" : "future";
        return (
          <li key={label} className="flex items-center gap-2 sm:gap-3" aria-current={state === "active" ? "step" : undefined}>
            {index > 0 && <span aria-hidden="true" className="h-px w-2 bg-line-strong sm:w-6" />}
            <span className="flex items-center gap-1.5 sm:gap-2">
              <Mark state={state} />
              <span className={`text-sm whitespace-nowrap ${state === "future" ? "text-dim" : state === "active" ? "text-text" : "text-muted"}`}>
                {label}
                <span className="sr-only">{state === "done" ? " (done)" : state === "active" ? " (current)" : ""}</span>
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Mark({ state }: { state: "done" | "active" | "future" }) {
  if (state === "done") {
    return (
      <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-text text-ink">
        <Icon name="check" size={11} />
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-accent">
        <span className="h-2 w-2 rounded-full bg-accent" />
      </span>
    );
  }
  return <span className="h-[18px] w-[18px] shrink-0 rounded-full border border-dashed border-dim" />;
}
