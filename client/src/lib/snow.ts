import { useSyncExternalStore } from "react";

// Is it snowing? Shared by the snow itself and the button that stops it, and
// remembered in this browser.

const KEY = "ocd_snow";
const listeners = new Set<() => void>();

/** Only in December and January. */
export const isSnowSeason = [11, 0].includes(new Date().getMonth());

function firstValue(): boolean {
  if (!isSnowSeason) return false;
  try {
    const saved = window.localStorage.getItem(KEY);
    if (saved) return saved === "on";
  } catch {
    // Without storage, it just starts again next time.
  }
  // People who ask their computer for less motion start without snow.
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

let snowing = firstValue();

export function toggleSnow() {
  snowing = !snowing;
  try {
    window.localStorage.setItem(KEY, snowing ? "on" : "off");
  } catch {
    // Still works until the page is closed.
  }
  listeners.forEach((listener) => listener());
}

export function useSnowing(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snowing,
  );
}
