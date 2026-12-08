import type { ReactNode } from "react";

// A dark card, or the inverted off-white one used for the verdict. Hovering
// only changes the border colour: no lift, no shadow.
export function Card({
  children,
  inverse = false,
  className = "",
  as: Tag = "section",
  label,
}: {
  children: ReactNode;
  inverse?: boolean;
  className?: string;
  as?: "section" | "div" | "article";
  label?: string;
}) {
  const look = inverse ? "bg-text text-ink" : "border border-line bg-surface-1 transition-colors hover:border-line-strong";
  return (
    <Tag aria-label={label} className={`rounded-card ${look} ${className}`}>
      {children}
    </Tag>
  );
}

export function CardTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <h2 className="text-lg font-medium tracking-tight">{children}</h2>
      {aside && <span className="font-mono text-xs text-muted">{aside}</span>}
    </div>
  );
}

// The small uppercase label above a block, like "WHAT THIS PROJECT IS".
export function Eyebrow({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <p className={`font-mono text-[11px] tracking-[0.12em] text-muted uppercase ${className}`}>{children}</p>;
}
