import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type Tab = { id: string; label: ReactNode; content: ReactNode };

// Arrow keys move between tabs, as screen-reader users expect.
export function Tabs({ tabs, aside, className = "" }: { tabs: Tab[]; aside?: ReactNode; className?: string }) {
  const [active, setActive] = useState(tabs[0]?.id);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const base = useId();
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];

  const onKey = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const jump = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
    if (!step && jump === null) return;
    event.preventDefault();
    const next = jump ?? (index + step + tabs.length) % tabs.length;
    setActive(tabs[next].id);
    buttons.current[next]?.focus();
  };

  return (
    <div className={`flex min-h-0 flex-col ${className}`}>
      <div className="flex items-center justify-between gap-4 border-b border-line p-2">
        <div role="tablist" className="flex flex-wrap gap-1">
          {tabs.map((tab, index) => {
            const selected = tab.id === current?.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  buttons.current[index] = node;
                }}
                role="tab"
                id={`${base}-${tab.id}`}
                aria-selected={selected}
                aria-controls={`${base}-${tab.id}-panel`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActive(tab.id)}
                onKeyDown={(event) => onKey(event, index)}
                className={`h-9 cursor-pointer rounded-full px-3.5 text-sm transition-colors ${selected ? "bg-text text-ink" : "text-muted hover:text-text"}`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        {aside && <span className="hidden pr-2 text-sm text-muted sm:block">{aside}</span>}
      </div>
      {current && (
        <div
          role="tabpanel"
          id={`${base}-${current.id}-panel`}
          aria-labelledby={`${base}-${current.id}`}
          tabIndex={0}
          className="min-h-0 flex-1 overflow-auto p-4"
        >
          {current.content}
        </div>
      )}
    </div>
  );
}
