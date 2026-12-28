import { useSyncExternalStore } from "react";

/**
 * Whether a media query matches, kept current as the window changes size.
 *
 * For the few places where a narrow screen needs a different component and
 * not merely different classes: the directory tree is a side column on a
 * laptop and a drawer on a phone, and rendering both and hiding one would
 * keep two trees, with two sets of expanded nodes, reading the directory.
 */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", notify);
      return () => list.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
    // Rendered on a server (the tests' static markup) there is no window:
    // assume the wide layout, which is the one with everything in view.
    () => true,
  );
}

/** Tailwind's `lg`: wide enough for the tree beside an entry, and the full nav. */
export const wideScreen = "(min-width: 1024px)";
