import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Link2, Loader2, Minus } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeRequest, Reference, ReferenceList } from "@/lib/api";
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
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { rdnOf } from "@/lib/values";
import { safeText } from "@/lib/display";
import { ActionTrigger } from "@/components/action-menu";

/**
 * What names this entry, and by which attribute.
 *
 * The link this replaces asked the same question and answered half of it. A
 * search returns the entries that matched a filter but never which term
 * matched, and that is the half removal needs: unpicking a reference is a
 * delete of one value of one *named* attribute on the *referring* entry, and a
 * group can hold somebody as both a member and its owner. So the server does
 * the matching and says which attribute each one used.
 *
 * The link's own argument was that a filter in the URL is shareable and
 * editable where a panel is not, which is true and is why "Open as a search" is
 * still here, running the same filter from the same builder.
 */
export function ReferencedByButton({
  dn,
  filter,
  searchBase,
  readOnly,
  onNavigate,
  onSearch,
}: {
  dn: string;
  /** The filter the server built for this entry, from `referencedByFilter`. */
  filter: string;
  /** Where "Open as a search" starts, normally the entry's naming context. */
  searchBase: string;
  readOnly: boolean;
  onNavigate: (dn: string) => void;
  onSearch?: (filter: string, base: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <ActionTrigger
        icon={<Link2 />}
        onSelect={() => setOpen(true)}
        title="Find every entry that names this one"
      >
        Referenced by
      </ActionTrigger>
      {open ? (
        <ReferencedByDialog
          dn={dn}
          filter={filter}
          searchBase={searchBase}
          readOnly={readOnly}
          onClose={() => setOpen(false)}
          onNavigate={(target) => {
            setOpen(false);
            onNavigate(target);
          }}
          onSearch={
            onSearch
              ? () => {
                  setOpen(false);
                  onSearch(filter, searchBase);
                }
              : undefined
          }
        />
      ) : null}
    </>
  );
}

const referenceLimit = 200;

function ReferencedByDialog({
  dn,
  filter,
  searchBase,
  readOnly,
  onClose,
  onNavigate,
  onSearch,
}: {
  dn: string;
  filter: string;
  searchBase: string;
  readOnly: boolean;
  onClose: () => void;
  onNavigate: (dn: string) => void;
  onSearch?: () => void;
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [change, setChange] = useState<ChangeRequest | null>(null);

  const query = useQuery<ReferenceList, ApiFailure>({
    queryKey: ["references", dn],
    queryFn: async () =>
      unwrap(
        await api.GET("/references", {
          params: { query: { dn, limit: referenceLimit } },
        }),
      ),
  });

  const references = query.data?.references ?? [];
  const shown = references.filter((r) => matches(r, text));

  return (
    <>
      <Dialog open onOpenChange={(o) => !o && onClose()}>
        <DialogContent wide>
          <DialogHeader>
            <DialogTitle>Referenced by</DialogTitle>
            <DialogDescription>
              Entries that name <span className="font-dn">{safeText(dn)}</span>, and the
              attribute each names it by.
            </DialogDescription>
          </DialogHeader>

          <DialogBody className="space-y-3">
            {query.isPending ? (
              <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Searching {searchBase}…
              </p>
            ) : null}

            {query.error ? (
              <ErrorNote title="Could not look for references" error={query.error} />
            ) : null}

            {query.data ? (
              <>
                {query.data.truncated ? (
                  // A list that quietly omits some is the worst answer
                  // available to "what would break if I deleted this".
                  <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
                    The search stopped at {referenceLimit} results, so there are
                    references this does not list. Open it as a search to page
                    through all of them.
                  </p>
                ) : null}

                <div className="flex items-center gap-2 text-sm">
                  <Badge variant="outline" className="tabular-nums">
                    {references.length}{" "}
                    {references.length === 1 ? "reference" : "references"}
                  </Badge>
                  {shown.length !== references.length ? (
                    <span className="text-muted-foreground">
                      {shown.length} shown
                    </span>
                  ) : null}
                  {query.data.searchedBase ? (
                    <span className="truncate font-dn text-xs text-muted-foreground">
                      in {safeText(query.data.searchedBase)}
                    </span>
                  ) : null}
                </div>

                {/* Always shown, because it is always true and there is nothing
                    to detect. The count comes from a search, and a search
                    returns the entries this bind may see -- one hidden by the
                    access rules is missing from it exactly as one that does not
                    exist is. The empty answer already says this; the non-empty
                    one carries the same risk, because acting on three
                    references you can see is no safer when there is a fourth
                    you cannot. */}
                <p className="text-xs text-muted-foreground">
                  Entries this session cannot read are not among these, and
                  nothing in the protocol distinguishes that from their not
                  existing.
                </p>

                {references.length > 0 ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="reference-filter">Filter</Label>
                    <Input
                      id="reference-filter"
                      className="font-dn"
                      value={text}
                      placeholder="part of a name, or an attribute"
                      onChange={(e) => setText(e.target.value)}
                    />
                  </div>
                ) : null}

                <ul className="divide-y divide-border rounded-md border border-border">
                  {shown.map((r) => (
                    <li
                      key={`${r.attribute}\u0000${r.dn}\u0000${r.value}`}
                      className="flex items-center gap-2 px-3 py-1.5"
                    >
                      <Badge variant="secondary" className="shrink-0 font-dn">
                        {safeText(r.attribute)}
                      </Badge>
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left font-dn text-sm hover:underline"
                        title={safeText(r.dn)}
                        onClick={() => onNavigate(r.dn)}
                      >
                        {safeText(r.rdn ?? rdnOf(r.dn))}
                      </button>
                      {readOnly ? null : (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="shrink-0 text-destructive"
                          onClick={() => setChange(removalOf(r))}
                        >
                          <Minus />
                          Remove
                        </Button>
                      )}
                    </li>
                  ))}
                  {shown.length === 0 && !query.isPending ? (
                    <li className="px-3 py-4 text-sm text-muted-foreground">
                      {references.length === 0
                        ? // Not "nothing names this entry, so deleting it would
                          // leave no reference dangling". That was a conclusion
                          // drawn from a search, and a search returns what this
                          // bind may see: an entry hidden by the access rules is
                          // missing from it exactly as one that does not exist
                          // is. The honest claim is about the search.
                          "Nothing this session can see names this entry."
                        : "Nothing here matches that."}
                    </li>
                  ) : null}
                </ul>

                {references.length > 0 && !readOnly ? (
                  <p className="text-xs text-muted-foreground">
                    Removing changes the entry doing the naming, not this one,
                    and names only the one value — so it cannot disturb anything
                    else that entry holds.
                  </p>
                ) : null}
              </>
            ) : null}
          </DialogBody>

          <DialogFooter>
            {onSearch ? (
              <Button
                variant="ghost"
                onClick={onSearch}
                title={filter}
                className="mr-auto"
              >
                <ExternalLink />
                Open as a search
              </Button>
            ) : null}
            <Button variant="outline" onClick={onClose}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ChangeDialog
        change={change}
        open={change !== null}
        onOpenChange={(o) => !o && setChange(null)}
        title="Remove this reference"
        onApplied={() => {
          setChange(null);
          void queryClient.invalidateQueries({ queryKey: ["references", dn] });
        }}
      />
    </>
  );
}

/**
 * removalOf builds the narrow modification, on the referring entry.
 *
 * The value is the one the directory returned rather than the subject's DN.
 * `uniqueMemberMatch` compares the optional UID as well as the DN, so deleting
 * a bare DN where the stored value carries a `#uid` suffix matches nothing —
 * and the directory would report the modification a success while the
 * reference survived it.
 */
export function removalOf(r: Reference): ChangeRequest {
  return {
    dn: r.dn,
    type: "modify",
    mods: [{ op: "delete", name: r.attribute, values: [{ text: r.value }] }],
  };
}

export function matches(r: Reference, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (needle === "") return true;
  return (
    r.dn.toLowerCase().includes(needle) ||
    r.attribute.toLowerCase().includes(needle)
  );
}
