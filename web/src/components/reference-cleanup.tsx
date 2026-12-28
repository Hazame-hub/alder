import { useQueries, useQuery } from "@tanstack/react-query";
import { Link2Off, ListChecks, Loader2 } from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type { ChangeRequest, Plan, Reference, ReferenceList } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { changeset } from "@/lib/changeset";
import { bulkDeleteCleanup, referenceCleanup } from "@/lib/reference-cleanup";
import { rdnOf } from "@/lib/values";
import { safeText } from "@/lib/display";

const shownAtFirst = 6;

/**
 * "Also remove from these groups", offered where a delete or a rename is
 * reviewed.
 *
 * The plan already says how many references the change would leave dangling.
 * This lists them -- `member`, `uniqueMember`, and a posixGroup's `memberUid`,
 * which names a login rather than a DN -- and offers to stage the updates to
 * the referring entries together with the change, in the changeset, where
 * they are planned and shown as LDIF like anything else before Apply.
 */
export function ReferenceCleanup({
  change,
  onStaged,
}: {
  change: ChangeRequest;
  /** Called once everything is staged; the caller closes and goes to review. */
  onStaged: () => void;
}) {
  const applies = change.type === "delete" || change.type === "modrdn";
  const query = useQuery<ReferenceList>({
    queryKey: ["references", change.dn],
    enabled: applies,
    retry: false,
    queryFn: async () =>
      unwrap(await api.GET("/references", { params: { query: { dn: change.dn, limit: 200 } } })),
  });

  if (!applies) return null;
  if (query.isPending) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Looking for groups and entries that name this one…
      </p>
    );
  }
  // A failed lookup says nothing either way, and the plan's own count above
  // still stands; there is simply no fix to offer.
  if (!query.data) return null;

  const { updates, unaffected, blocked } = referenceCleanup(change, query.data.references);
  if (updates.length === 0 && blocked.length === 0) return null;

  const rows = query.data.references.filter(
    (r) => r.dn.toLowerCase() !== change.dn.toLowerCase() && !unaffected.includes(r),
  );
  const deleting = change.type === "delete";
  const moving = change.type === "modrdn" && Boolean(change.newSuperior?.trim());
  // "Delete <DN>", as a table's selection and Delete with contents label
  // theirs, so one changeset does not mix three styles for one action.
  const label = deleting
    ? `Delete ${change.dn}`
    : `${moving ? "Move" : "Rename"} ${rdnOf(change.dn)}`;
  const naming = updates.length + new Set(blocked.map((r) => r.dn.toLowerCase())).size;
  const entries = naming === 1 ? "1 entry" : `${naming} entries`;
  const name = naming === 1 ? "names" : "name";

  const stage = () => {
    if (blocked.length > 0) return;
    const outcome = changeset.addMany([...updates, { change, label }]);
    if (outcome.staged === 0) return;
    changeset.requestCheck();
    onStaged();
  };

  return (
    <section
      aria-label="References to this entry"
      className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
    >
      <div className="flex items-start gap-2 text-warning-tint-foreground">
        <Link2Off className="mt-0.5 size-4 shrink-0" />
        <p>
          {deleting
            ? `${entries} still ${name} this entry. Deleting it alone leaves ${naming === 1 ? "it" : "them"} pointing at nothing.`
            : `${entries} ${name} this entry by its current name. ${moving ? "Moving" : "Renaming"} it alone leaves ${naming === 1 ? "it" : "them"} pointing at the old one.`}
        </p>
      </div>
      <ul className="ml-6 space-y-0.5">
        {rows.slice(0, shownAtFirst).map((r) => (
          <li key={`${r.attribute}\u0000${r.dn}\u0000${r.value}`} className="flex items-center gap-2">
            <Badge variant="secondary" className="font-dn">
              {safeText(r.attribute)}
            </Badge>
            <span className="truncate font-dn text-xs" title={safeText(r.dn)}>
              {safeText(r.rdn ?? rdnOf(r.dn))}
            </span>
          </li>
        ))}
        {rows.length > shownAtFirst ? (
          <li className="text-xs text-muted-foreground">and {rows.length - shownAtFirst} more</li>
        ) : null}
      </ul>
      {query.data.truncated ? (
        <p className="ml-6 text-xs text-warning-tint-foreground">
          The search stopped at its bound, so there may be more than these.
        </p>
      ) : null}
      {unaffected.length > 0 ? (
        <p className="ml-6 text-xs text-muted-foreground">
          {unaffected.length === 1 ? "One posixGroup names" : `${unaffected.length} posixGroups name`} it
          by login, which this rename does not change, so they are left as they are.
        </p>
      ) : null}
      {blocked.length > 0 ? (
        <div role="alert" className="ml-6 space-y-1 text-xs text-warning-tint-foreground">
          {blocked.map((r) => (
            <p key={`${r.attribute}\u0000${r.dn}`}>
              {safeText(r.rdn ?? rdnOf(r.dn))} would be left with no {safeText(r.attribute)}, which
              its object class requires, so the directory would refuse removing it. Add another{" "}
              {safeText(r.attribute)} to it, or delete it, first.
            </p>
          ))}
          <p>
            Nothing is offered to stage until then: deleting this entry with the other updates
            would leave {blocked.length === 1 ? "that entry" : "those entries"} naming an entry
            that is gone.
          </p>
        </div>
      ) : null}
      {blocked.length === 0 ? (
        <div className="ml-6 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={stage}>
            <ListChecks />
            {naming === 1
              ? deleting
                ? "Also remove from this entry"
                : "Also update this entry"
              : deleting
                ? `Also remove from these ${entries}`
                : `Also update these ${entries}`}
          </Button>
          <span className="text-xs text-muted-foreground">
            Stages {updates.length + 1} changes in the changeset, the updates first, and checks
            their plan there. Nothing is written until you apply it.
          </span>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The same cleanup, offered under a changeset's plan when its deletions would
 * leave references dangling (a table's "Stage deletions" goes straight to the
 * changeset, with no Delete dialog to offer it in). The updates are staged in
 * front of the first deletion, and the plan is made again.
 */
export function BulkReferenceCleanup({
  plan,
  staged,
  onStaged,
}: {
  plan: Plan;
  /** The staged changes the plan was made for, in order. */
  staged: ChangeRequest[];
  /** Called once the updates are staged, to plan again. */
  onStaged: () => void;
}) {
  const deletes = plan.items
    .filter((item) => (item.references?.dangling ?? 0) > 0)
    .map((item) => staged[item.index])
    .filter((c): c is ChangeRequest => c?.type === "delete");
  const queries = useQueries({
    queries: deletes.map((d) => ({
      queryKey: ["references", d.dn],
      retry: false,
      queryFn: async () =>
        unwrap(await api.GET("/references", { params: { query: { dn: d.dn, limit: 200 } } })),
    })),
  });
  if (deletes.length === 0) return null;
  if (queries.some((q) => q.isPending)) {
    return (
      <p className="mb-4 flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Looking for the groups and entries these deletions leave pointing at nothing…
      </p>
    );
  }
  const lists = new Map<string, Reference[]>();
  deletes.forEach((d, i) => {
    const data = queries[i]?.data as ReferenceList | undefined;
    if (data) lists.set(d.dn.toLowerCase(), data.references);
  });
  const truncated = queries.some((q) => (q.data as ReferenceList | undefined)?.truncated);
  const { updates, blocked } = bulkDeleteCleanup(
    deletes,
    (dn) => lists.get(dn.toLowerCase()) ?? [],
    staged,
  );
  if (updates.length === 0 && blocked.length === 0) return null;

  const firstDelete = staged.findIndex((c) => c.type === "delete");
  const stage = () => {
    if (blocked.length > 0) return;
    const outcome = changeset.addMany(updates, firstDelete < 0 ? undefined : firstDelete);
    if (outcome.staged === 0) return;
    onStaged();
  };
  const n = updates.length;

  return (
    <section
      aria-label="References these deletions leave dangling"
      className="mb-4 space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
    >
      <div className="flex items-start gap-2 text-warning-tint-foreground">
        <Link2Off className="mt-0.5 size-4 shrink-0" />
        <p>
          {n + new Set(blocked.map((r) => r.dn.toLowerCase())).size === 1
            ? "1 entry still names"
            : `${n + new Set(blocked.map((r) => r.dn.toLowerCase())).size} entries still name`}{" "}
          entries this changeset deletes. Applying it as it is leaves those references pointing at
          nothing.
        </p>
      </div>
      <ul className="ml-6 space-y-0.5">
        {updates.slice(0, shownAtFirst).map((u) => (
          <li key={u.change.dn} className="truncate font-dn text-xs" title={safeText(u.change.dn)}>
            {safeText(u.label)}
          </li>
        ))}
        {updates.length > shownAtFirst ? (
          <li className="text-xs text-muted-foreground">and {updates.length - shownAtFirst} more</li>
        ) : null}
      </ul>
      {truncated ? (
        <p className="ml-6 text-xs text-warning-tint-foreground">
          A search stopped at its bound, so there may be more than these.
        </p>
      ) : null}
      {blocked.length > 0 ? (
        <div role="alert" className="ml-6 space-y-1 text-xs text-warning-tint-foreground">
          {blocked.map((r) => (
            <p key={`${r.attribute}\u0000${r.dn}\u0000${r.value}`}>
              {safeText(r.rdn ?? rdnOf(r.dn))} would be left with no {safeText(r.attribute)}, which
              its object class requires, so the directory would refuse removing it. Add another{" "}
              {safeText(r.attribute)} to it, or delete it, first.
            </p>
          ))}
          <p>Nothing is offered to stage until then.</p>
        </div>
      ) : (
        <div className="ml-6 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={stage}>
            <ListChecks />
            {n === 1
              ? "Stage 1 update before these deletions"
              : `Stage ${n} updates before these deletions`}
          </Button>
          <span className="text-xs text-muted-foreground">
            Each removes the deleted entries&apos; values from one entry. The plan is made again;
            nothing is written until you apply it.
          </span>
        </div>
      )}
    </section>
  );
}
