/**
 * The browser tab's title for a screen: "Schema · localhost:10389 · Alder",
 * or "Schema · Alder" before there is a connection to name.
 *
 * A single-page application that leaves the title at "Alder" on every screen
 * gives a screen reader, the tab strip and the history menu nothing to tell
 * one page from another (WCAG 2.4.2).
 */
export function documentTitle(heading: string, server?: { host?: string; port?: number } | null): string {
  const parts = [heading.trim()].filter(Boolean);
  if (server?.host) parts.push(server.port ? `${server.host}:${server.port}` : server.host);
  parts.push("Alder");
  return parts.join(" · ");
}
