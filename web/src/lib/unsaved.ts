import type { AppSearch } from "@/lib/route";
import { changeset } from "@/lib/changeset";

/**
 * Whether a navigation leaves the entry being edited.
 *
 * The entry editor asks before the router takes it away. What counts as
 * leaving is another page or another entry; the same entry under a different
 * spelling of its DN is still the same entry, so DNs are compared folded.
 */
export function leavesEntry(current: AppSearch, next: AppSearch): boolean {
  const view = (s: AppSearch) => s.view ?? "overview";
  const dn = (s: AppSearch) => (s.dn ?? "").toLowerCase();
  return view(current) !== view(next) || dn(current) !== dn(next);
}

/**
 * The browser asks before a reload or a closed tab drops the changeset.
 *
 * The changeset lives in memory and nowhere else -- a staged password change
 * carries the new password, and browser storage is not where that goes (see
 * lib/changeset) -- so a reload loses it. Losing it is accepted; losing it
 * without being asked was not. Returns the uninstall, for tests.
 */
export function guardChangesetOnUnload(target: EventTarget = window): () => void {
  const onBeforeUnload = (e: Event) => {
    const event = e as BeforeUnloadEvent;
    if (changeset.all().length === 0) return;
    event.preventDefault();
    // Chromium still wants returnValue set before it will ask.
    event.returnValue = "";
  };
  target.addEventListener("beforeunload", onBeforeUnload);
  return () => target.removeEventListener("beforeunload", onBeforeUnload);
}
