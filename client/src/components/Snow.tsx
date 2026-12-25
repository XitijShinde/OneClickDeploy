import { useEffect, useRef } from "react";
import { isSnowSeason, toggleSnow, useSnowing } from "../lib/snow";

type Flake = { x: number; y: number; size: number; speed: number; sway: number; phase: number; opacity: number };

const PIXELS_PER_FLAKE = 13_000;
const MAX_FLAKES = 130;

// Small flakes are slower and fainter, so they look further away.
function newFlake(width: number, height: number): Flake {
  const depth = Math.random();
  return {
    x: Math.random() * width,
    y: Math.random() * height,
    size: 0.8 + depth * 2,
    speed: 18 + depth * 34,
    sway: 6 + Math.random() * 14,
    phase: Math.random() * Math.PI * 2,
    opacity: 0.2 + depth * 0.45,
  };
}

function letItSnow(canvas: HTMLCanvasElement): () => void {
  const context = canvas.getContext("2d");
  if (!context) return () => {};
  let flakes: Flake[] = [];
  let width = 0;
  let height = 0;
  let frame = 0;
  let last = performance.now();

  const resize = () => {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = width * scale;
    canvas.height = height * scale;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--color-text");
    const count = Math.min(MAX_FLAKES, Math.round((width * height) / PIXELS_PER_FLAKE));
    flakes = Array.from({ length: count }, (_, index) => flakes[index] ?? newFlake(width, height));
  };

  const draw = (now: number) => {
    // Browsers pause this in a hidden tab, so a long gap must not make a jump.
    const seconds = Math.min((now - last) / 1000, 0.05);
    last = now;
    context.clearRect(0, 0, width, height);
    for (const flake of flakes) {
      flake.y += flake.speed * seconds;
      flake.phase += seconds * 0.7;
      if (flake.y > height + 5) Object.assign(flake, newFlake(width, height), { y: -5 });
      context.globalAlpha = flake.opacity;
      context.beginPath();
      context.arc(flake.x + Math.sin(flake.phase) * flake.sway, flake.y, flake.size, 0, Math.PI * 2);
      context.fill();
    }
    frame = requestAnimationFrame(draw);
  };

  resize();
  window.addEventListener("resize", resize);
  frame = requestAnimationFrame(draw);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", resize);
  };
}

/** Light snow over the whole page. Clicks go straight through it. */
export function Snow() {
  const snowing = useSnowing();
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => (snowing && ref.current ? letItSnow(ref.current) : undefined), [snowing]);
  return snowing ? <canvas ref={ref} aria-hidden="true" className="pointer-events-none fixed inset-0 z-[45] h-full w-full" /> : null;
}

export function SnowButton() {
  const snowing = useSnowing();
  if (!isSnowSeason) return null;
  const label = snowing ? "Stop snow" : "Start snow";
  return (
    <button
      type="button"
      onClick={toggleSnow}
      title={label}
      aria-label={label}
      className={`ml-auto inline-flex h-9 cursor-pointer items-center gap-2 rounded-full border border-line bg-surface-1 px-2.5 text-sm transition-colors hover:border-line-strong hover:text-text ${snowing ? "text-text" : "text-dim"}`}
    >
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        {[0, 60, 120].map((angle) => (
          <path key={angle} transform={`rotate(${angle} 10 10)`} d="M10 2v16M7.8 3.6L10 5.8l2.2-2.2M7.8 16.4l2.2-2.2 2.2 2.2" />
        ))}
      </svg>
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}
