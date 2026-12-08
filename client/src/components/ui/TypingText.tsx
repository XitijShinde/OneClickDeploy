// The explanation as it streams in, with a blinking lime caret while it grows.
// The text is already arriving piece by piece, so nothing is faked here.
export function TypingText({ text, typing, className = "" }: { text: string; typing: boolean; className?: string }) {
  return (
    <p className={className}>
      {text}
      {typing && <span aria-hidden="true" className="ml-0.5 inline-block h-[1.05em] w-[0.5em] translate-y-[0.15em] animate-blink bg-accent" />}
    </p>
  );
}
