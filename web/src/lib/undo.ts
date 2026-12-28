import { useSyncExternalStore } from "react";
import type { RecoveryBundle } from "@/lib/api";

/**
 * The bundle somebody asked to undo, for the one dialog that reviews it.
 *
 * "Undo" is offered on the "Change applied" toast and on a changeset's
 * result, and both are rendered far from anywhere a dialog could live. So the
 * request goes through this store and the undo host, mounted beside the
 * toasts, picks it up. Undo is not a second write path: the host turns the
 * bundle into its compensating changes and hands them to the same review every
 * change goes through (see docs/RECOVERY.md and DECISIONS 2026-09-14).
 *
 * In memory only. The bundle goes with the tab, as it always did.
 */
let requested: RecoveryBundle | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export const undo = {
  request(bundle: RecoveryBundle) {
    requested = bundle;
    emit();
  },
  current(): RecoveryBundle | null {
    return requested;
  },
  clear() {
    requested = null;
    emit();
  },
};

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useUndoRequest(): RecoveryBundle | null {
  return useSyncExternalStore(subscribe, undo.current, undo.current);
}

/**
 * Whether a change type is prepared for recovery without being asked.
 *
 * A modification, a delete and a rename are the changes an operator most
 * often wants back, and for one entry a bundle costs one read Alder already
 * makes for the plan check (DECISIONS 2026-09-14 measured 69 µs to 103 µs).
 * An add is put back by a delete, which needs no bundle to see.
 */
export function recoveryByDefault(type: string | undefined): boolean {
  return type === "modify" || type === "delete" || type === "modrdn";
}
