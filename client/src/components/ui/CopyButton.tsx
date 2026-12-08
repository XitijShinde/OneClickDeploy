import { useState } from "react";

// Copies text and says "Copied" for a moment.
export function CopyButton({
  text,
  label = "Copy",
  className = "",
  inverse = false,
}: {
  text: string;
  label?: string;
  className?: string;
  inverse?: boolean; // On the off-white cards.
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Some browsers block the clipboard; the text can still be selected by hand.
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      className={`inline-flex h-8 cursor-pointer items-center rounded-full border px-3 text-xs font-medium transition-colors ${inverse ? "border-ink-line text-ink hover:border-ink" : "border-line text-text hover:border-line-strong"} ${className}`}
    >
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}
