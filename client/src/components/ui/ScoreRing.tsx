// The readiness score as a ring that fills up when it appears.
// Colours come from the theme: pass the class for the ring's stroke.

const RADIUS = 48;
const LENGTH = 2 * Math.PI * RADIUS;

export function ScoreRing({
  score,
  strokeClass = "stroke-ink",
  trackClass = "stroke-ink-line",
  size = 112,
}: {
  score: number;
  strokeClass?: string;
  trackClass?: string;
  size?: number;
}) {
  const filled = (Math.max(0, Math.min(100, score)) / 100) * LENGTH;

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg viewBox="0 0 112 112" width={size} height={size} className="-rotate-90" aria-hidden="true">
        <circle cx="56" cy="56" r={RADIUS} fill="none" strokeWidth="8" className={trackClass} />
        <circle
          cx="56"
          cy="56"
          r={RADIUS}
          fill="none"
          strokeWidth="8"
          strokeLinecap="round"
          className={strokeClass}
          strokeDasharray={`${filled} ${LENGTH}`}
          style={{ ["--ring-length" as string]: `${filled}`, animation: "ring-fill 1.2s ease-out both" }}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center font-mono text-3xl font-medium" aria-label={`Score ${score} out of 100`}>
        {score}
      </span>
    </div>
  );
}
