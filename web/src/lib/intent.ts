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

/**
 * "New user" or "New group", asked for from the jump palette. The dialog
 * belongs to a host the app shell mounts once, so the command works from any
 * page rather than only from the view whose header has the button.
 */
const templateListeners = new Set<(view: string) => void>();

export function requestNewFromTemplate(view: string): void {
  templateListeners.forEach((l) => l(view));
}

/** Calls `fn` with the view whenever the palette asks for a new entry from a template. */
export function useNewFromTemplateRequest(fn: (view: string) => void): void {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  useEffect(() => {
    const listener = (view: string) => latest.current(view);
    templateListeners.add(listener);
    return () => {
      templateListeners.delete(listener);
    };
  }, []);
}
