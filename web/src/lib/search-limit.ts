/**
 * The search page's Limit box, and what "Load more" asks for next.
 *
 * The box used to coerce on every keystroke -- `Number(v) || 100` -- so
 * clearing it to type a new number put 100 back under the cursor. It holds
 * text now, and this decides what that text means when the search runs.
 */

/** What an empty or unusable box runs with, and what the URL defaults to. */
export const defaultLimit = 100;

/** The server's own ceiling (directory.MaxResults). */
export const maxLimit = 10_000;

/** The limit the text asks for, or null when it is empty or not a usable number. */
export function parseLimit(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= maxLimit ? n : null;
}

/**
 * How many entries the next "Load more" asks for, with this many already
 * loaded: as many again, at least a hundred, never past the ceiling. The same
 * doubling as nextLimit, as a page that continues the search.
 */
export function nextPageSize(loaded: number): number {
  return Math.max(0, nextLimit(loaded) - loaded);
}

/**
 * The limit after one more "Load more": double, at least a hundred more, never
 * past the ceiling. Doubling keeps the clicks to a handful between a hundred
 * and ten thousand, where a fixed step would be a hundred clicks.
 */
export function nextLimit(limit: number): number {
  return Math.min(maxLimit, limit + Math.max(defaultLimit, limit));
}
