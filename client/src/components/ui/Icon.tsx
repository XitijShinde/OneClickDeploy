// Small line icons drawn by hand, so nothing looks like a stock icon set.
// They take the colour of the text around them.

const PATHS = {
  check: "M4 10.5l3.5 3.5L16 6",
  arrow: "M4 10h12M11 5l5 5-5 5",
  arrowUpRight: "M6 14L14 6M7 6h7v7",
  upload: "M10 14V4M5.5 8.5L10 4l4.5 4.5M4 16h12",
  chevron: "M7 5l5 5-5 5",
  lock: "M6 9V7a4 4 0 018 0v2M5 9h10v8H5z",
  trash: "M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11",
  link: "M8.5 11.5l3-3M7 9l-2 2a2.8 2.8 0 004 4l2-2M13 11l2-2a2.8 2.8 0 00-4-4L9 7",
  copy: "M7 7V4h9v9h-3M4 7h9v9H4z",
  database: "M4 5c0 1.4 2.7 2.5 6 2.5S16 6.4 16 5M4 5c0-1.4 2.7-2.5 6-2.5S16 3.6 16 5M4 5v10c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5M4 10c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5",
  plus: "M10 4v12M4 10h12",
  cube: "M10 2.5l7 4v7l-7 4-7-4v-7zM3 6.5l7 4 7-4M10 10.5v7",
  x: "M5 5l10 10M15 5L5 15",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, className = "" }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
