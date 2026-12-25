import type { ChangeRequest, EntryTemplate, TemplateRendering } from "./api";
import { parentOf } from "./values";

/** The templates "New ..." offers on a view: the usable ones for that view. */
export function templatesFor(all: EntryTemplate[] | undefined, view: string): EntryTemplate[] {
  return (all ?? []).filter((t) => t.view === view);
}

/** "New user", "New group": the button's label for a view. */
export function newLabel(view: string): string {
  switch (view) {
    case "users":
      return "New user";
    case "groups":
      return "New group";
    default:
      return "New entry";
  }
}

/**
 * What was allocated, in a sentence the review dialog carries: the number is a
 * value in the change like any other, and the reviewer should know where it
 * came from.
 */
export function allocationLine(r: Pick<TemplateRendering, "allocated">): string {
  return r.allocated
    .map((a) =>
      a.highestInUse === undefined
        ? `${a.attribute} ${a.value}, the first of its range (none in use)`
        : `${a.attribute} ${a.value}, the next free after ${a.highestInUse}`,
    )
    .join("; ");
}

/**
 * Where most of a view's entries live: the parent DN that holds the most of
 * them, compared case-insensitively, or null for none. "Create under" starts
 * here when the template names no parent, because a new user belongs beside
 * the existing ones (ou=people) far more often than at the top of the suffix.
 * A tie goes to the parent seen first.
 */
export function busiestParent(dns: string[]): string | null {
  const counts = new Map<string, { dn: string; n: number }>();
  let best: { dn: string; n: number } | null = null;
  for (const dn of dns) {
    const parent = parentOf(dn);
    if (parent === "") continue;
    const key = parent.toLowerCase();
    const seen = counts.get(key) ?? { dn: parent, n: 0 };
    seen.n += 1;
    counts.set(key, seen);
    if (!best || seen.n > best.n) best = seen;
  }
  return best?.dn ?? null;
}

/** The first value of an attribute in an add change, if it has one. */
export function addedValue(change: ChangeRequest, attribute: string): string | null {
  const folded = attribute.toLowerCase();
  const attr = change.attributes?.find((a) => a.name.toLowerCase() === folded);
  const v = attr?.values?.[0];
  return v?.text ?? null;
}

/**
 * inSentence lower-cases a template title for use after "New", leaving an
 * acronym alone: "User" reads "New user", and "POSIX group" stays "New POSIX
 * group" rather than becoming "New posix group".
 */
export function inSentence(title: string): string {
  if (/^[A-Z]{2}/.test(title)) return title;
  return title.charAt(0).toLowerCase() + title.slice(1);
}
