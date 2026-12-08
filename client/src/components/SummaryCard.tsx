import { useEffect, useState } from "react";
import { Card } from "./shared";

// The explanation the server writes while it works. Text arrives in pieces, and
// this reveals it a few characters at a time so it reads like typing.

const CHARS_PER_TICK = 3;
const TICK_MS = 16;

export function SummaryCard({ text, streaming }: { text: string; streaming: boolean }) {
  const [shown, setShown] = useState(0);

  useEffect(() => {
    if (shown >= text.length) return;
    const timer = setTimeout(() => setShown((count) => Math.min(text.length, count + CHARS_PER_TICK)), TICK_MS);
    return () => clearTimeout(timer);
  }, [shown, text]);

  // Starting again with a new project resets the typing.
  useEffect(() => {
    if (text.length === 0) setShown(0);
  }, [text]);

  const caughtUp = shown >= text.length;
  if (text.length === 0 && !streaming) return null;

  return (
    <Card title="What this project is">
      <p className="max-w-3xl text-lg leading-relaxed whitespace-pre-line">
        {/* Plain text only: React escapes it, so nothing from the AI can render as markup. */}
        {text.slice(0, shown)}
        {(streaming || !caughtUp) && (
          <span aria-hidden="true" className="ml-0.5 inline-block h-[1.1em] w-[2px] animate-pulse bg-route align-text-bottom" />
        )}
      </p>
      {text.length === 0 && streaming && <p className="text-muted">Reading your project…</p>}
    </Card>
  );
}
