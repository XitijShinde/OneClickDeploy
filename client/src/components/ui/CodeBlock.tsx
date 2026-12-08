import { CopyButton } from "./CopyButton";

// A diff: the line to remove in coral, the line to add in lime. Text only,
// never HTML, so code from an upload can't run in the page.
export function DiffBlock({ before, after, note }: { before?: string; after?: string; note?: string }) {
  const lines = (text: string | undefined) => (text ? text.replace(/\s+$/, "").split("\n") : []);
  return (
    <div className="overflow-hidden rounded-code font-mono text-[13px] leading-relaxed">
      {lines(before).map((line, index) => (
        <div key={`b${index}`} className="bg-bad-bg px-3.5 py-1.5 whitespace-pre-wrap text-bad-text">
          <span aria-hidden="true">− </span>
          <span className="sr-only">Remove: </span>
          {line}
        </div>
      ))}
      {lines(after).map((line, index) => (
        <div key={`a${index}`} className="bg-ok-tint px-3.5 py-1.5 whitespace-pre-wrap text-plus">
          <span aria-hidden="true">+ </span>
          <span className="sr-only">Add: </span>
          {line}
        </div>
      ))}
      {note && <div className="bg-surface-2 px-3.5 py-2 font-sans text-sm text-muted">{note}</div>}
    </div>
  );
}

export function CodeBlock({ lines, copy }: { lines: { text: string; prompt?: boolean }[]; copy?: boolean }) {
  return (
    <div className="relative rounded-code border border-line bg-bg px-4 py-3 font-mono text-[13px] leading-relaxed">
      {lines.map((line, index) => (
        <div key={index} className="whitespace-pre-wrap">
          {line.prompt && <span className="text-dim">$ </span>}
          {line.text}
        </div>
      ))}
      {copy && lines.length > 0 && (
        <div className="absolute top-2 right-2">
          <CopyButton text={lines.map((line) => line.text).join("\n")} />
        </div>
      )}
    </div>
  );
}
