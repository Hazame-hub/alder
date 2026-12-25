import type { components } from "@/lib/api.gen";
import { looksLocked } from "@/lib/locked";
import { escapeFilterValue } from "@/lib/filter-builder";

type SearchResultEntry = components["schemas"]["SearchResultEntry"];

/**
 * Narrowing a table of entries to the ones a typed word appears in.
 *
 * This filters rows already fetched. It does not re-run the search, and it
 * cannot reach an entry the search stopped short of -- the caller says so on
 * screen, because a filter that silently searches less than the directory
 * holds is how somebody concludes an account does not exist.
 *
 * Matched against: the DN, every value on the row, and the word "locked" for
 * an entry whose lock attributes say so. The last is there because the values
 * behind that badge are "true" and a generalised timestamp, and "which of
 * these accounts cannot log in" is the question the list is opened for.
 */
export function narrowRows(entries: SearchResultEntry[], needle: string): SearchResultEntry[] {
  const q = needle.trim().toLowerCase();
  if (q === "") return entries;
  return entries.filter((e) => {
    if (e.dn.toLowerCase().includes(q)) return true;
    if ("locked".includes(q) && looksLocked(e.attributes ?? [])) return true;
    return (e.attributes ?? []).some((a) =>
      (a.values ?? []).some((v) => (v.text ?? "").toLowerCase().includes(q)),
    );
  });
}

/**
 * The attributes a typed word is looked for in, when the directory is asked.
 *
 * The names people search by. An attribute the server does not define makes
 * its term Undefined, which an OR treats as false on both servers, so the
 * list does not need trimming to the schema.
 */
export const serverNarrowAttributes = ["uid", "cn", "sn", "givenName", "displayName", "mail", "ou", "description"];

/**
 * The view's own filter, narrowed by a word, for the directory to answer.
 *
 * Used once the view has stopped at its limit: narrowing the fetched rows can
 * then only say "not on this page", and an account created a minute ago is
 * exactly the one that is not. The word goes through the RFC 4515 escaper, so
 * a parenthesis or an asterisk typed into the box is a character to find, not
 * structure.
 */
export function serverNarrowFilter(viewFilter: string, needle: string): string | null {
  const q = needle.trim();
  if (q === "") return null;
  const value = escapeFilterValue(q);
  const terms = serverNarrowAttributes.map((a) => `(${a}=*${value}*)`).join("");
  const own = viewFilter.trim().startsWith("(") ? viewFilter.trim() : `(${viewFilter.trim()})`;
  return `(&${own}(|${terms}))`;
}
