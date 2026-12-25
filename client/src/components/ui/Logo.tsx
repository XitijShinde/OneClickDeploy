import { useId } from "react";

// An "O" being clicked. The gap around the pointer is cut out with a mask, so
// the logo works on any background. client/public/favicon.svg is the same shape.
const LETTER = "M492 329H697A139 139 0 0 1 836 468V695A180 180 0 0 1 656 875H486A180 180 0 0 1 306 695V515A186 186 0 0 1 492 329ZM526 461A86 86 0 0 0 440 547V651A86 86 0 0 0 526 737H616A84 84 0 0 0 700 653V541A80 80 0 0 0 620 461Z";
const POINTER = "M754 679L921 757L839 783L803 865Z";
const RAYS = "M897 556L868 616M961 609L909 648M932 693L987 699";

export function Logo({ name = "oneclickdeploy" }: { name?: string | null }) {
  const gap = useId();
  return (
    <span className="flex items-center gap-2.5">
      <svg viewBox="300 323 706 564" aria-hidden="true" className="h-8 w-10 shrink-0" strokeLinejoin="round" strokeLinecap="round">
        <mask id={gap} maskUnits="userSpaceOnUse" x="300" y="323" width="706" height="564">
          <rect x="300" y="323" width="706" height="564" fill="white" />
          <path d={POINTER} fill="black" stroke="black" strokeWidth="94" />
        </mask>
        <path d={LETTER} mask={`url(#${gap})`} className="fill-accent" />
        <path d={POINTER} strokeWidth="26" className="fill-text stroke-text" />
        <path d={RAYS} fill="none" strokeWidth="26" className="stroke-accent" />
      </svg>
      {name && <span className="text-[17px] font-medium tracking-tight">{name}</span>}
    </span>
  );
}
