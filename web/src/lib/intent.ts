import { useEffect, useRef } from "react";

/**
 * "New entry", asked for from somewhere that does not own the dialog.
 *
 * The jump palette offers it as a command, and the dialog belongs to the
 * entry panel, a different subtree. The same reasoning as lib/navigate: one
 * narrow channel for one rare request, not a general event bus. The palette
 * offers the command only while an entry panel is on screen to hear it.
 */

const listeners = new Set<() => void>();

export function requestNewEntry(): void {
  listeners.forEach((l) => l());
}

/** Calls `fn` whenever somebody asks for a new entry, for as long as the caller is mounted. */
export function useNewEntryRequest(fn: () => void): void {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  useEffect(() => {
    const listener = () => latest.current();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}
