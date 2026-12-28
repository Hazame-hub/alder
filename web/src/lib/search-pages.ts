import type { SearchResponse } from "@/lib/api";

/** What one request of a continued search asks for. */
export type SearchPage = {
  /** How many entries this page may bring. */
  size: number;
  /** The previous page's cookie; absent for the first page. */
  cookie?: string;
};

/**
 * The pages of one search as the single answer the results show.
 *
 * Entries in the order they came; truncation and the cookie from the last
 * page, which is the one that says whether there is more; the command from
 * the first, which is the search as typed; the time only for a single page. A DN the server returned twice --
 * possible when an entry moves across a page boundary between pages -- is
 * kept once, because the table keys its rows by DN.
 */
export function joinPages(pages: SearchResponse[]): SearchResponse {
  const first = pages[0];
  const last = pages[pages.length - 1];
  if (!first || !last) return { entries: [], truncated: false };
  const seen = new Set<string>();
  const entries = [];
  for (const page of pages) {
    for (const entry of page.entries) {
      if (seen.has(entry.dn)) continue;
      seen.add(entry.dn);
      entries.push(entry);
    }
  }
  const referrals = [...new Set(pages.flatMap((p) => p.referrals ?? []))];
  return {
    ...first,
    entries,
    truncated: last.truncated,
    cookie: last.cookie,
    referrals: referrals.length > 0 ? referrals : undefined,
    // One page's time would read as the whole search's.
    took: pages.length === 1 ? first.took : undefined,
  };
}
