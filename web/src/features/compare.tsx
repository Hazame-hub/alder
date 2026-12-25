import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { GitCompare, Loader2 } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { AttributeComparison, EntryComparison } from "@/lib/api";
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
import { Checkbox } from "@/components/ui";
import { ErrorNote } from "@/components/change-dialog";
import { displayText, rdnOf } from "@/lib/values";
import { safeText } from "@/lib/display";
import { serverLabel, useReference } from "@/lib/reference";
import { ActionTrigger } from "@/components/action-menu";

/**
 * Why does this account work and that one not.
 *
 * Two things make this more than a text diff, and both come from the server.
 * Each side is annotated from its *own* object classes, so an attribute one
 * entry's classes require and it does not hold shows up — and that absence is
 * frequently the whole answer, while being invisible to any diff of what is
 * present. And a sensitive attribute is compared on presence alone: that a
 * password is set is not the secret, but whether two entries hold the same one
 * is not a question this product answers.
 */
export function CompareButton({ dn }: { dn: string }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <ActionTrigger
        icon={<GitCompare />}
        onSelect={() => setOpen(true)}
        title="Compare this entry against another, attribute by attribute"
      >
        Compare
      </ActionTrigger>
      {open ? <CompareDialog left={dn} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function CompareDialog({ left, onClose }: { left: string; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [right, setRight] = useState("");
  const [operational, setOperational] = useState(true);
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  // With a reference server attached (B6), the right entry can be read from
  // it: the same entry on two servers, which is the question a replica
  // raises. The left is always this session's own.
  const reference = useReference();
  const [onReference, setOnReference] = useState(false);
  const rightOn = onReference && reference ? "reference" : "session";

  const query = useQuery<EntryComparison, ApiFailure>({
    queryKey: ["compare", left, right, operational, rightOn],
    enabled: right !== "",
    queryFn: async () =>
      unwrap(
        await api.GET("/compare", {
          params: {
            query: {
              left,
              right,
              includeOperational: operational,
              rightOn: rightOn === "reference" ? "reference" : undefined,
            },
          },
        }),
      ),
  });

  const rows = query.data?.attributes ?? [];
  const shown = onlyDifferences ? rows.filter((r) => r.status !== "same") : rows;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent wide>
        <DialogHeader>
          <DialogTitle>Compare</DialogTitle>
          <DialogDescription>
            <span className="font-dn">{safeText(left)}</span> against another entry.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="compare-right">Compare against</Label>
            <div className="flex gap-2">
              <Input
                id="compare-right"
                className="font-dn"
                value={typed}
                placeholder="uid=someone,ou=people,dc=example,dc=test"
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && setRight(typed.trim())}
              />
              <Button
                disabled={typed.trim() === ""}
                onClick={() => setRight(typed.trim())}
              >
                Compare
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              The DN of the entry to compare against — usually already on your
              clipboard from the one you were just looking at.
            </p>
            {reference ? (
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={onReference} onCheckedChange={(v) => setOnReference(v === true)} />
                  Read it from the reference,{" "}
                  <span className="font-dn">{safeText(serverLabel(reference))}</span>
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setOnReference(true);
                    setTyped(left);
                    setRight(left);
                  }}
                >
                  Compare with this entry on the reference
                </Button>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={onlyDifferences}
                onCheckedChange={(v) => setOnlyDifferences(v === true)}
              />
              Only what differs
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={operational}
                onCheckedChange={(v) => setOperational(v === true)}
              />
              <span>
                Include what the directory owns
                <span className="block text-xs text-muted-foreground">
                  Mostly noise — but a lock is operational, and is sometimes the
                  whole answer.
                </span>
              </span>
            </label>
          </div>

          {query.isPending && right !== "" ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Reading both entries…
            </p>
          ) : null}

          {query.error ? (
            <ErrorNote title="Could not compare these entries" error={query.error} />
          ) : null}

          {query.data ? (
            <>
              {/* A difference in structural class explains most of the rows
                  under it, so it is read first. */}
              <div className="grid gap-2 sm:grid-cols-2">
                {[query.data.left, query.data.right].map((side, i) => (
                  <div key={i} className="rounded-md border border-border px-3 py-2">
                    <div className="truncate font-dn text-sm" title={safeText(side.dn)}>
                      {safeText(side.rdn ?? rdnOf(side.dn))}
                    </div>
                    {/* Two servers: each side says which it was read from. */}
                    {side.server ? (
                      <div className="truncate text-xs text-muted-foreground">
                        on <span className="font-dn">{safeText(side.server)}</span>
                        {i === 1 ? " (reference, read-only)" : ""}
                      </div>
                    ) : null}
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {side.structural ? (
                        <span className="font-dn">{safeText(side.structural)}</span>
                      ) : (
                        <span className="text-warning-tint-foreground">
                          no single structural class
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge variant="outline" className="tabular-nums">
                  {query.data.counts.same} same
                </Badge>
                <Badge variant="warning" className="tabular-nums">
                  {query.data.counts.differs} differ
                </Badge>
                <Badge variant="secondary" className="tabular-nums">
                  {query.data.counts.leftOnly} only on the left
                </Badge>
                <Badge variant="secondary" className="tabular-nums">
                  {query.data.counts.rightOnly} only on the right
                </Badge>
                {/* Only when there are any: an operator comparing two entries
                    that hold no secrets should not be shown a zero. */}
                {query.data.counts.withheld > 0 ? (
                  <Badge variant="outline" className="tabular-nums">
                    {query.data.counts.withheld} withheld
                  </Badge>
                ) : null}
                {query.data.counts.undetermined > 0 ? (
                  <Badge variant="warning" className="tabular-nums">
                    {query.data.counts.undetermined} not comparable
                  </Badge>
                ) : null}
              </div>

              <p className="text-xs text-muted-foreground">
                Values are compared byte for byte, except DNs, which are compared
                as DNs — so the directory may still consider two values here the
                same under the attribute&apos;s matching rule.
              </p>

              <ul className="divide-y divide-border rounded-md border border-border">
                {shown.map((row) => (
                  <CompareRow key={row.name} row={row} />
                ))}
                {shown.length === 0 ? (
                  <li className="px-3 py-4 text-sm text-muted-foreground">
                    {rows.length === 0
                      ? "Nothing to compare."
                      : "These two entries are identical in every attribute compared."}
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

function CompareRow({ row }: { row: AttributeComparison }) {
  return (
    <li className="px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-dn text-sm font-medium">{safeText(row.name)}</span>
        <StatusBadge row={row} />
        {row.left.required && !row.left.present ? (
          <Badge variant="warning">required on the left, and absent</Badge>
        ) : null}
        {row.right.required && !row.right.present ? (
          <Badge variant="warning">required on the right, and absent</Badge>
        ) : null}
        {row.left.present && !row.left.permitted ? (
          <Badge variant="warning">not permitted on the left</Badge>
        ) : null}
        {row.right.present && !row.right.permitted ? (
          <Badge variant="warning">not permitted on the right</Badge>
        ) : null}
      </div>

      {row.status === "undetermined" ? (
        // Which side could not be read is the whole of the answer here: it is
        // what tells an operator this is a limit on their own access rather
        // than something about the two entries.
        <p className="mt-1 text-xs text-warning-tint-foreground">
          Not comparable. This session may not read {row.name} on the{" "}
          {row.left.denied ? "left" : "right"}, so its absence there says
          nothing about the entry.
        </p>
      ) : row.withheld ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Withheld. {row.left.present ? "Set" : "Not set"} on the left,{" "}
          {row.right.present ? "set" : "not set"} on the right
          {row.status === "withheld"
            ? " — whether they hold the same value is not reported."
            : "."}
        </p>
      ) : (
        <div className="mt-1 grid gap-0.5">
          {(row.values ?? []).map((v, i) => (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span
                className={
                  v.side === "both"
                    ? "w-14 shrink-0 text-muted-foreground"
                    : "w-14 shrink-0 font-medium text-warning-tint-foreground"
                }
              >
                {v.side === "both" ? "both" : v.side}
              </span>
              <span className="min-w-0 flex-1 break-all font-dn">
                {safeText(displayText(v.value))}
              </span>
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function StatusBadge({ row }: { row: AttributeComparison }) {
  switch (row.status) {
    case "same":
      return <Badge variant="outline">same</Badge>;
    case "differs":
      return <Badge variant="warning">differs</Badge>;
    case "leftOnly":
      return <Badge variant="secondary">only on the left</Badge>;
    case "rightOnly":
      return <Badge variant="secondary">only on the right</Badge>;
    // Its own badge, never "same". The server did not compare these values, so
    // nothing here may suggest they match.
    case "withheld":
      return <Badge variant="outline">withheld</Badge>;
    case "undetermined":
      return <Badge variant="warning">cannot tell</Badge>;
    // "same" used to live here, so any status this build did not know about
    // was rendered as agreement. The API may add a status within 1.x and a
    // client is expected to fall through -- falling through to the one claim
    // that is never safe to invent is not what that means.
    default:
      return <Badge variant="outline">{row.status}</Badge>;
  }
}
