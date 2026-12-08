import { useEffect, useRef, useState } from "react";
import type { LogLine } from "../../../shared/plan";
import { CopyButton } from "./shared";

// The raw platform log, for anyone who wants it. Hidden by default, because a
// beginner shouldn't need it. Every line is rendered as plain text by React,
// never as HTML, so nothing in a log can run in the page.

const LEVEL_CLASS: Record<LogLine["level"], string> = {
  info: "text-sheet",
  warn: "text-caution-soft",
  error: "bg-bad/40 text-bad-soft",
};

export function DeployLogs({ lines, open, onToggle }: { lines: LogLine[]; open: boolean; onToggle: () => void }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  // Follows new lines unless the reader has scrolled up to look at something.
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    const box = boxRef.current;
    if (open && following && box) box.scrollTop = box.scrollHeight;
  }, [lines.length, open, following]);

  const onScroll = () => {
    const box = boxRef.current;
    if (box) setFollowing(box.scrollHeight - box.scrollTop - box.clientHeight < 24);
  };

  return (
    <div className="mt-4">
      <button type="button" onClick={onToggle} aria-expanded={open} className="cursor-pointer text-sm underline">
        {open ? "Hide technical logs" : `Show technical logs${lines.length > 0 ? ` (${lines.length} lines)` : ""}`}
      </button>

      {open && (
        <div className="mt-2 border border-ink bg-ink">
          <div className="flex items-center justify-between border-b border-muted px-3 py-2 text-xs text-line">
            <span>{following ? "Following new lines" : "Paused while you scroll"}</span>
            <CopyButton text={lines.map((line) => line.text).join("\n")} label="Copy logs" dark />
          </div>
          <div
            ref={boxRef}
            onScroll={onScroll}
            className="max-h-80 overflow-auto px-3 py-2 font-mono text-xs leading-relaxed"
            role="log"
            aria-live="off"
          >
            {lines.length === 0 ? (
              <p className="text-line">No log lines yet.</p>
            ) : (
              lines.map((line, index) => (
                <div key={index} className={`whitespace-pre-wrap break-words ${LEVEL_CLASS[line.level]}`}>
                  {line.text}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
