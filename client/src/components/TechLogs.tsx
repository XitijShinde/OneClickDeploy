import { useEffect, useRef, useState } from "react";
import type { LogLine } from "../../../shared/plan";
import { Collapsible, CopyButton } from "./ui";

// The raw platform log, tucked away because a beginner shouldn't need it.
// Lines are rendered as plain text, so nothing in a log can run in the page.

const LEVEL: Record<LogLine["level"], string> = {
  info: "text-muted",
  warn: "text-warn-text",
  error: "bg-bad-bg text-bad-text",
};

export function TechLogs({ lines, open, onToggle }: { lines: LogLine[]; open: boolean; onToggle: (open: boolean) => void }) {
  const box = useRef<HTMLDivElement | null>(null);
  // Follows new lines unless the reader has scrolled up to look at something.
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    if (open && following && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines.length, open, following]);

  const onScroll = () => {
    const el = box.current;
    if (el) setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  return (
    <Collapsible
      open={open}
      onToggle={onToggle}
      className="border-t border-line pt-4"
      header={<span className="text-sm text-muted">Technical logs · {lines.length} line{lines.length === 1 ? "" : "s"}</span>}
    >
      <div className="mt-3 rounded-code border border-line bg-bg">
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <span className="font-mono text-[11px] text-dim">{following ? "Following new lines" : "Paused while you scroll"}</span>
          <CopyButton text={lines.map((line) => line.text).join("\n")} label="Copy logs" />
        </div>
        <div ref={box} onScroll={onScroll} role="log" className="max-h-56 overflow-auto px-3 py-2 font-mono text-xs leading-relaxed">
          {lines.length === 0 ? (
            <p className="text-dim">No log lines yet.</p>
          ) : (
            lines.map((line, index) => (
              <div key={index} className={`rounded-sm px-1 whitespace-pre-wrap ${LEVEL[line.level]}`}>
                {line.text}
              </div>
            ))
          )}
        </div>
      </div>
    </Collapsible>
  );
}
