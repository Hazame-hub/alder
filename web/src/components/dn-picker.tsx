import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Loader2, Search as SearchIcon } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { SearchResponse } from "@/lib/api";
import { rdnOf } from "@/lib/values";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ErrorNote } from "@/components/change-dialog";
import { safeText } from "@/lib/display";

/**
 * DnPicker finds an entry and returns its DN.
 *
 * It exists because a DN-valued attribute previously had to be typed by hand,
 * which for `member` -- adding somebody to a group, the most common thing
 * anyone does to a directory -- meant transcribing a full distinguished name
 * without a typo.
 *
 * It is deliberately generic rather than a group-membership feature. Every
 * attribute whose syntax is a DN gets it: member, uniqueMember, manager,
 * secretary, seeAlso, owner. Special-casing groups would have solved one case
 * and left the rest.
 */
export function DnPicker({
  open,
  onOpenChange,
  onPick,
  baseDn,
  title,
  /** Filter suggestion for the attribute being filled, e.g. people for member. */
  suggestedFilter = "(objectClass=person)",
  /** What the suggestion restricts to, in words: "people", "groups", "containers". */
  restrictionLabel,
  /**
   * Says why an entry cannot be picked, such as "already a member", or null.
   * A marked entry is listed with the reason and left unpickable.
   */
  unavailable,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (dn: string) => void;
  baseDn: string;
  title?: string;
  suggestedFilter?: string;
  restrictionLabel?: string;
  unavailable?: (dn: string) => string | null;
}) {
  const [term, setTerm] = useState("");
  const [filter, setFilter] = useState(suggestedFilter);
  // What was last searched for. Typing searches after a pause; Enter and the
  // Search button search at once. The query key is this, so a slow answer to
  // an older term never replaces the answer to a newer one.
  const [asked, setAsked] = useState(() => nameFilter(suggestedFilter, ""));
  const wanted = nameFilter(filter, term);

  useEffect(() => {
    if (!open) return;
    setTerm("");
    setFilter(suggestedFilter);
    setAsked(nameFilter(suggestedFilter, ""));
  }, [open, suggestedFilter]);

  useEffect(() => {
    if (!open || wanted === asked) return;
    const t = setTimeout(() => setAsked(wanted), 300);
    return () => clearTimeout(t);
  }, [open, wanted, asked]);

  const search = useQuery<SearchResponse, ApiFailure>({
    queryKey: ["dn-picker", baseDn, asked],
    enabled: open && baseDn !== "",
    retry: false,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.POST("/search", {
          body: {
            baseDn,
            scope: "sub",
            filter: asked,
            attributes: ["cn", "uid", "objectClass"],
            limit: 50,
            pageSize: 50,
          },
          signal,
        }),
      ),
  });
  const searchNow = () => {
    if (wanted === asked) void search.refetch();
    else setAsked(wanted);
  };
  const busy = search.isFetching;
  const custom = filter !== suggestedFilter;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent wide className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title ?? "Choose an entry"}</DialogTitle>
          <DialogDescription>
            Searching below <span className="font-dn">{safeText(baseDn)}</span>
            {restrictionLabel && !custom ? `, ${restrictionLabel} only` : null}
          </DialogDescription>
        </DialogHeader>

        <DialogBody>
          <div className="flex items-end gap-2">
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="pick-term">Name contains</Label>
              <Input
                id="pick-term"
                value={term}
                autoFocus
                placeholder="alice"
                className="font-dn"
                aria-describedby="pick-term-hint"
                onChange={(e) => setTerm(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    searchNow();
                  }
                }}
              />
            </div>
            <Button onClick={searchNow} disabled={busy} aria-busy={busy}>
              {busy ? <Loader2 className="animate-spin" /> : <SearchIcon />}
              Search
            </Button>
          </div>
          <p id="pick-term-hint" className="mt-1 text-xs text-muted-foreground">
            Results update as you type. Matches the name, login, mail and
            organizational unit.
          </p>

          <details className="mt-2 text-sm" open={custom || undefined}>
            <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
              Advanced: restrict with an LDAP filter
            </summary>
            <div className="mt-2 space-y-1.5">
              <Label htmlFor="pick-filter">Restricted to</Label>
              <Input
                id="pick-filter"
                value={filter}
                className="font-dn"
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    searchNow();
                  }
                }}
              />
              <p className="text-xs text-muted-foreground">
                Combined with the name above into one filter. Both are escaped, so
                a name containing filter characters searches for those characters.
              </p>
            </div>
          </details>

          {search.isError ? (
            <div className="mt-4">
              <ErrorNote title="The search failed" error={search.error} />
            </div>
          ) : null}

          {search.data ? (
            <div className="mt-4">
              <div
                className="mb-1 flex items-center gap-2 text-xs text-muted-foreground"
                aria-live="polite"
              >
                <span>
                  {search.data.entries.length}{" "}
                  {search.data.entries.length === 1 ? "match" : "matches"}
                </span>
                {search.data.truncated ? (
                  <Badge variant="warning">truncated — narrow the search</Badge>
                ) : null}
              </div>
              <ul className="divide-y divide-border rounded-md border border-border">
                {search.data.entries.map((entry) => {
                  const why = unavailable?.(entry.dn) ?? null;
                  return (
                    <li key={entry.dn}>
                      <button
                        type="button"
                        disabled={why !== null}
                        className="block w-full min-w-0 px-3 py-2 text-left transition-colors hover:bg-accent/60 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                        onClick={() => {
                          onPick(entry.dn);
                          onOpenChange(false);
                        }}
                      >
                        <div className="flex items-center gap-2 font-dn text-sm">
                          <span className="min-w-0 truncate">{safeText(rdnOf(entry.dn))}</span>
                          {why !== null ? (
                            <Badge variant="secondary" className="shrink-0 font-sans">
                              {why}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="truncate font-dn text-xs text-muted-foreground">
                          {safeText(entry.dn)}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {search.data.entries.length === 0 ? (
                <p className="rounded-md border border-border px-3 py-4 text-sm text-muted-foreground">
                  Nothing matched.
                </p>
              ) : null}
            </div>
          ) : search.isPending && open ? (
            <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Searching…
            </p>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * nameFilter combines the restriction with the typed name.
 *
 * The typed value is escaped here so the filter shown to the user is one they
 * can read and trust. The server parses and re-escapes it regardless, so this
 * is the readable layer rather than the security boundary.
 */
export function nameFilter(restriction: string, term: string): string {
  const trimmed = term.trim();
  if (!trimmed) return restriction || "(objectClass=*)";
  const v = escapeFilterValue(trimmed);
  const byName = `(|(cn=*${v}*)(uid=*${v}*)(sn=*${v}*)(mail=*${v}*)(ou=*${v}*))`;
  return restriction ? `(&${restriction}${byName})` : byName;
}

function escapeFilterValue(v: string): string {
  return v.replace(/[\\*()\0]/g, (c) => {
    switch (c) {
      case "\\":
        return "\\5c";
      case "*":
        return "\\2a";
      case "(":
        return "\\28";
      case ")":
        return "\\29";
      default:
        return "\\00";
    }
  });
}
