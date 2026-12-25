import { useSyncExternalStore } from "react";
import { isTV } from "./keys";

let touch: boolean | undefined;
/**
 * A phone or tablet: no focus highlight, and nothing scrolls because something
 * got focus. Never true on the TV (its pointer is the Magic Remote).
 */
export function isTouch(): boolean {
  return (touch ??= !isTV() && matchMedia("(pointer: coarse)").matches);
}

// Matches Tailwind's `lg`, where the TV/laptop layout starts.
const small = matchMedia("(max-width: 1023.98px)");
const watch = (cb: () => void) => {
  small.addEventListener("change", cb);
  return () => small.removeEventListener("change", cb);
};

/** The phone layout: tabs at the bottom, no on-screen keyboard. */
export function useCompact(): boolean {
  return useSyncExternalStore(watch, () => small.matches);
}
