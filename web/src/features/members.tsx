import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Users } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { MemberList } from "@/lib/api";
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
import { rdnOf } from "@/lib/values";
import { safeText } from "@/lib/display";
import { ActionTrigger } from "@/components/action-menu";

/**
 * Who is actually in this group.
 *
 * The entry view already lists the `member` values, and for a flat group that
 * is the whole answer. It stops being one the moment a group holds another
 * group: `cn=everyone` in the test harness lists five members and contains no
 * people at all, because every one of the five is itself a group — and three
 * hundred people are in it.
 *
 * So this shows the people, and for each one the chain of groups that brought
 * them in. That chain is the part a flat list cannot give you and the part you
 * need in order to remove somebody from the *right* group.
 */
export function ExpandMembersButton({ dn, onNavigate }: {
  dn: string;
  onNavigate: (dn: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <ActionTrigger
        icon={<Users />}
        onSelect={() => setOpen(true)}
        title="Resolve this group's membership, following nested groups"
      >
        Members
      </ActionTrigger>
      {open ? (
        <MembersDialog
          dn={dn}
          onClose={() => setOpen(false)}
          onNavigate={(target) => {
            setOpen(false);
            onNavigate(target);
          }}
        />
      ) : null}
    </>
  );
}

const memberLimit = 500;

function MembersDialog({ dn, onClose, onNavigate }: {
  dn: string;
  onClose: () => void;
  onNavigate: (dn: string) => void;
}) {
  const [text, setText] = useState("");

  const query = useQuery<MemberList, ApiFailure>({
    queryKey: ["members", dn],
    queryFn: async () =>
      unwrap(await api.GET("/members", {
        params: { query: { dn, limit: memberLimit } },
      })),
  });

  const all = query.data?.members ?? [];
  // Groups are the structure, people are the answer. Showing them together
  // buries the answer in the structure.
  const people = all.filter((m) => !m.group);
  const groups = all.filter((m) => m.group);

  const needle = text.trim().toLowerCase();
  const shown = needle
    ? people.filter((m) => m.dn.toLowerCase().includes(needle))
    : people;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
<DialogContent wide className="screen-shell">
  <DialogHeader className="border-b border-border pb-4">
  <p className="screen-kicker">Directory access</p>
  <DialogTitle className="text-xl tracking-tight">Members</DialogTitle>
          <DialogDescription>
            Everyone in <span className="font-dn">{safeText(dn)}</span>, including through
            nested groups.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3">
          {query.isPending ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Walking the membership…
            </p>
          ) : null}

          {query.error ? (
            <ErrorNote title="Could not resolve the membership" error={query.error} />
          ) : null}

          {query.data ? (
            <>
              {query.data.truncated ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
                  The walk stopped at {memberLimit} members, so this list is not
                  everybody. When the question is who can get in, a list that
                  quietly omits people is worse than no list.
                </p>
              ) : null}

              {query.data.cycles?.length ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
                  These groups contain themselves, directly or through others,
                  so the walk stopped rather than looping:{" "}
                  <span className="font-dn">{safeText(query.data.cycles.join(", "))}</span>
                </p>
              ) : null}

              {/* Warning rather than destructive, and no verdict in the text.
                  This used to read "an entry deleted while a group went on
                  naming it", in red. Half the time that is wrong: a member this
                  session may not read answers exactly the same way as one that
                  was deleted, because a server refuses access by saying "no
                  such object". Somebody auditing who can reach a system was
                  being told a member was gone while they were still in the
                  group. */}
              {query.data.dangling?.length ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
                  Named as members, but the directory says there is no such
                  entry — either they were deleted while this group went on
                  naming them, or they exist and this session may not see them.
                  The directory answers the same way to both:{" "}
                  <span className="font-dn">{safeText(query.data.dangling.join(", "))}</span>
                </p>
              ) : null}

              {/* Kept apart from the list above: a read that was refused, timed
                  out or lost its connection says nothing about the entry, not
                  even "no such object". */}
              {query.data.errors?.length ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
                  <p>
                    These members could not be read, so nothing is known about
                    them — they are neither counted nor followed:
                  </p>
                  <ul className="mt-1 space-y-0.5">
                    {query.data.errors.map((e) => (
                      <li key={e.dn}>
                        <span className="font-dn">{safeText(e.dn)}</span> — {safeText(e.message)}
                        {e.ldapCode !== undefined ? ` (result ${e.ldapCode})` : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {query.data.unresolvable?.length ? (
                <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  Not distinguished names, so they cannot be followed to an
                  entry — <span className="font-dn">memberUid</span> holds a
                  login name and <span className="font-dn">memberURL</span> a
                  search:{" "}
                  <span className="font-dn">
                    {safeText(query.data.unresolvable.join(", "))}
                  </span>
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge variant="outline" className="tabular-nums">
                  {people.length} {people.length === 1 ? "member" : "members"}
                </Badge>
                {groups.length > 0 ? (
                  <Badge variant="secondary" className="tabular-nums">
                    through {groups.length} nested{" "}
                    {groups.length === 1 ? "group" : "groups"}
                  </Badge>
                ) : null}
                {shown.length !== people.length ? (
                  <span className="text-muted-foreground">{shown.length} shown</span>
                ) : null}
              </div>

              {people.length > 0 ? (
                <div className="space-y-1.5">
                  <Label htmlFor="member-filter">Filter</Label>
                  <Input
                    id="member-filter"
                    className="font-dn"
                    value={text}
                    placeholder="part of a name"
                    onChange={(e) => setText(e.target.value)}
                  />
                </div>
              ) : null}

              <ul className="divide-y divide-border rounded-md border border-border">
                {shown.map((m) => (
                  <li key={m.dn} className="flex items-center gap-2 px-3 py-1.5">
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left font-dn text-sm hover:underline"
                      title={safeText(m.dn)}
                      onClick={() => onNavigate(m.dn)}
                    >
                      {safeText(m.rdn ?? rdnOf(m.dn))}
                    </button>
                    {m.direct ? (
                      <Badge variant="outline" className="shrink-0">direct</Badge>
                    ) : (
                      // The chain, innermost group first, because that is the
                      // one you would edit to remove them.
                      <span
                        className="shrink-0 truncate font-dn text-xs text-muted-foreground"
                        title={safeText((m.via ?? []).join(" → "))}
                      >
                        via {safeText((m.via ?? []).map((v) => rdnOf(v)).join(" → "))}
                      </span>
                    )}
                  </li>
                ))}
                {shown.length === 0 && !query.isPending ? (
                  <li className="px-3 py-4 text-sm text-muted-foreground">
                    {people.length === 0
                      ? "This group contains nobody."
                      : "Nothing here matches that."}
                  </li>
                ) : null}
              </ul>
            </>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
