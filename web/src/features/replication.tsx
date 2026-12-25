import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, ArrowUpFromLine, Loader2, Radio, TriangleAlert } from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type { ApiFailure } from "@/lib/api";
import type { components } from "@/lib/api.gen";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { serverLabel, useReference } from "@/lib/reference";
import { ActionTrigger } from "@/components/action-menu";

type ReplicationReport = components["schemas"]["ReplicationReport"];
type ReplicatedSuffix = components["schemas"]["ReplicatedSuffix"];
type ReplicationLink = components["schemas"]["ReplicationLink"];
type ReplicationCursor = components["schemas"]["ReplicationCursor"];
type ReplicationConflicts = components["schemas"]["ReplicationConflicts"];
type EntryReplication = components["schemas"]["EntryReplication"];
type ReplicationComparison = components["schemas"]["ReplicationComparison"];
type ReplicationVerdict = components["schemas"]["ReplicationVerdict"];
type ReplicationOriginComparison = components["schemas"]["ReplicationOriginComparison"];

/**
 * What this server records about its own replication.
 *
 * Read on request rather than on load, for the same reason the entry counts
 * on this page are: it is a search of the configuration tree, and the overview
 * is the page that opens instantly.
 *
 * The three questions, in the order an operator asks them: is this a supplier
 * or a consumer, who is it linked to, and how far along is it. The third is
 * the only one both servers answer the same way, and it is the one that tells
 * you whether replication is actually working — so it is not buried.
 */
export function ReplicationCard() {
  const session = useQuery({
    queryKey: ["session"],
    queryFn: async () => unwrap(await api.GET("/session")),
  });
  const report = useMutation<ReplicationReport, ApiFailure>({
    mutationFn: async () => unwrap(await api.GET("/replication", {})),
  });
  // The other half of "compare the numbers between two servers": with a
  // reference server attached (B6), its own record read beside this one, so
  // the comparison no longer needs a disconnect.
  const reference = useReference();
  const referenceReport = useMutation<ReplicationReport, ApiFailure>({
    mutationFn: async () =>
      unwrap(await api.GET("/replication", { params: { query: { on: "reference" } } })),
  });
  // A report read from one reference is not the next one's: detaching keeps
  // this card mounted and a mutation's result outlives the queries the
  // detach removes, so it would be shown under the new reference's host.
  const referenceLabel = serverLabel(reference);
  // The two records compared per origin (1.41), by the API so the command
  // line and this card cannot disagree. Asked for with the reference's
  // report, and forgotten with it.
  const comparison = useMutation<ReplicationComparison, ApiFailure>({
    mutationFn: async () => unwrap(await api.GET("/replication/compare", {})),
  });
  const resetReferenceReport = referenceReport.reset;
  const resetComparison = comparison.reset;
  useEffect(() => {
    resetReferenceReport();
    resetComparison();
  }, [referenceLabel, resetReferenceReport, resetComparison]);
  const beside = reference !== null && (referenceReport.data || referenceReport.isError);

  return (
    <section className="screen-shell rounded-lg border border-border shadow-sm">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3 text-sm font-medium">
        <span className="screen-kicker mr-1">Operations</span>
        <Radio className="size-4 text-muted-foreground" />
        Replication
        {report.data && !beside ? <RoleBadge role={report.data.role} /> : null}
        {reference && report.data && !beside ? (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={() => {
              referenceReport.mutate();
              comparison.mutate();
            }}
            disabled={referenceReport.isPending}
          >
            {referenceReport.isPending ? <Loader2 className="animate-spin" /> : null}
            Show the reference beside it
          </Button>
        ) : null}
      </header>

      {!report.data && !report.isError ? (
        <div className="space-y-1 px-4 py-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => report.mutate()}
            disabled={report.isPending}
          >
            {report.isPending ? <Loader2 className="animate-spin" /> : <Radio />}
            Read this server's replication
          </Button>
          <p className="text-xs text-muted-foreground">
            Whether this server supplies or receives changes, who it is linked to, and how far
            along it is. Reads the configuration tree, so it is asked for rather than loaded.
          </p>
        </div>
      ) : null}

      {report.isError ? (
        <div className="px-4 py-3">
          <ErrorNote title="Replication could not be read" error={report.error} />
        </div>
      ) : null}

      {report.data && beside && (comparison.data || comparison.isError) ? (
        <div className="border-b border-border px-4 py-3">
          {comparison.isError ? (
            <ErrorNote title="The two records could not be compared" error={comparison.error} />
          ) : comparison.data ? (
            <ComparisonBody comparison={comparison.data} />
          ) : null}
        </div>
      ) : null}

      {report.data && beside ? (
        // Two columns, each headed by the server it was read from: two
        // reports that do not say which is which are worse than one.
        <div className="grid gap-3 px-4 py-3 lg:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <ColumnHead label="This server" server={serverLabel(session.data)} role={report.data.role} />
            <ReportBody report={report.data} conflicts />
          </div>
          <div className="min-w-0 space-y-2">
            <ColumnHead
              label="The reference, read-only"
              server={serverLabel(reference)}
              role={referenceReport.data?.role}
            />
            {referenceReport.isError ? (
              <ErrorNote title="The reference's replication could not be read" error={referenceReport.error} />
            ) : referenceReport.data ? (
              <ReportBody report={referenceReport.data} conflicts={false} />
            ) : null}
          </div>
        </div>
      ) : report.data ? (
        <div className="space-y-3 px-4 py-3">
          <ReportBody report={report.data} conflicts />
        </div>
      ) : null}
    </section>
  );
}

/**
 * The two records compared, per suffix and per origin. Above the columns
 * because it is the answer; the columns stay, with the raw values, because
 * a change sequence is what operators paste to each other.
 */
function ComparisonBody({ comparison }: { comparison: ReplicationComparison }) {
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Compared with the reference</span>
        <VerdictBadge verdict={comparison.verdict} />
      </div>
      <p className="text-xs text-muted-foreground">{safeText(comparison.why)}</p>
      {comparison.suffixes.map((suffix) => (
        <div key={suffix.dn} className="rounded-md border px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-dn [overflow-wrap:anywhere]">{safeText(suffix.dn)}</span>
            <VerdictBadge verdict={suffix.verdict} />
          </div>
          {suffix.why ? (
            <div className="mt-0.5 text-xs text-muted-foreground">{safeText(suffix.why)}</div>
          ) : null}
          <ul className="mt-1 space-y-0.5">
            {suffix.origins.map((origin) => (
              <li key={origin.origin} className="text-xs">
                {describeOrigin(origin)}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {comparison.verdict === "in_step" || comparison.suffixes.some((s) => s.verdict === "in_step") ? (
        <p className="text-xs text-muted-foreground">{safeText(comparison.caveat)}</p>
      ) : null}
    </div>
  );
}

function VerdictBadge({ verdict }: { verdict: ReplicationVerdict }) {
  switch (verdict) {
    case "in_step":
      return <Badge variant="success">in step</Badge>;
    case "a_behind":
      return <Badge variant="warning">this server is behind</Badge>;
    case "b_behind":
      return <Badge variant="warning">the reference is behind</Badge>;
    case "diverged":
      return <Badge variant="warning">each holds changes the other lacks</Badge>;
    case "not_comparable":
      return <Badge variant="outline">not comparable</Badge>;
    default:
      return <Badge variant="outline">incomplete</Badge>;
  }
}

/** A span in the words a person uses. Under a second is said as such: on a
 * server that stamps whole seconds, two changes in the same one are ordered
 * by sequence and have no span. */
export function formatSpan(seconds: number): string {
  if (seconds < 1) return "less than a second";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** One origin's line. Never a count of changes: a change sequence says when,
 * not how many. In step carries the age of the latest change, because a link
 * that stopped looks the same as one with nothing to send. */
export function describeOrigin(origin: ReplicationOriginComparison, now: Date = new Date()): string {
  const who = `server ${safeText(origin.origin)}`;
  switch (origin.verdict) {
    case "in_step": {
      const at = origin.a?.at ?? origin.b?.at;
      const age = at ? ` (latest change ${ago(at, now)})` : "";
      if (origin.tolerated) {
        return `${who}: within tolerance, ${formatSpan(origin.spanSeconds)} apart${age}`;
      }
      return `${who}: in step${age}`;
    }
    case "a_behind":
      return origin.a
        ? `${who}: this server lacks its changes made in the ${formatSpan(origin.spanSeconds)} before ${formatMoment(origin.b?.at ?? "")}`
        : `${who}: this server holds nothing from it`;
    case "b_behind":
      return origin.b
        ? `${who}: the reference lacks its changes made in the ${formatSpan(origin.spanSeconds)} before ${formatMoment(origin.a?.at ?? "")}`
        : `${who}: the reference holds nothing from it`;
    default:
      return `${who}: ${safeText(origin.verdict)}`;
  }
}

function ColumnHead({
  label,
  server,
  role,
}: {
  label: string;
  server: string;
  role?: ReplicationReport["role"];
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border pb-1.5 text-sm">
      <span className="font-medium">{label}</span>
      <span className="font-dn text-xs text-muted-foreground">{safeText(server)}</span>
      {role ? <RoleBadge role={role} /> : null}
    </div>
  );
}

/**
 * One server's report. The reference's is shown without the conflicts
 * search, which reads the session's own server and would answer for the
 * wrong one.
 */
function ReportBody({ report, conflicts }: { report: ReplicationReport; conflicts: boolean }) {
  return (
    <div className="space-y-3">
      <p className="text-sm">{safeText(report.why)}</p>

      {report.suffixes.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing in this server's configuration sets up a link to another server.
        </p>
      ) : (
        report.suffixes.map((suffix) => <SuffixBlock key={suffix.dn} suffix={suffix} conflicts={conflicts} />)
      )}

      {(report.unread ?? []).map((unread) => (
        <p key={unread.where} className="rounded-md border p-3 text-xs">
          <span className="font-dn">{safeText(unread.where)}</span> could not be read, so this
          is not the whole answer — {safeText(unread.reason)}.
        </p>
      ))}

      <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-tint-foreground">
        {safeText(report.disclaimer)}
      </p>
    </div>
  );
}

function RoleBadge({ role }: { role: ReplicationReport["role"] }) {
  const look: Record<string, { label: string; variant: "success" | "outline" | "warning" }> = {
    supplier: { label: "supplier", variant: "success" },
    consumer: { label: "consumer", variant: "outline" },
    both: { label: "supplier and consumer", variant: "success" },
    none: { label: "not replicated", variant: "outline" },
  };
  const it = look[role] ?? { label: role, variant: "outline" as const };
  return <Badge variant={it.variant}>{it.label}</Badge>;
}

function SuffixBlock({ suffix, conflicts }: { suffix: ReplicatedSuffix; conflicts: boolean }) {
  return (
    <div className="rounded-md border p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-dn text-sm [overflow-wrap:anywhere]">{safeText(suffix.dn)}</span>
        {suffix.serverId ? (
          <span className="text-xs text-muted-foreground">
            this server is id <span className="font-medium">{safeText(suffix.serverId)}</span>
          </span>
        ) : null}
      </div>

      {suffix.cursors.length > 0 ? (
        <div className="mt-2">
          <div className="text-xs font-medium">How far along this server is</div>
          <ul className="mt-0.5 space-y-0.5">
            {suffix.cursors.map((cursor) => (
              <li key={cursor.origin + cursor.raw} className="text-xs">
                <CursorLine cursor={cursor} />
              </li>
            ))}
          </ul>
          {/* The one sentence that makes the numbers above usable. Comparing
              them between two servers is the whole method, and nobody guesses
              that from a timestamp on its own. */}
          <p className="mt-1 text-xs text-muted-foreground">
            Compare them with the other server&apos;s — add it as a reference from the header to read
            it beside this one. The same numbers mean the two are in step.
          </p>
        </div>
      ) : null}

      {suffix.links.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {suffix.links.map((link) => (
            <li key={link.dn + link.name}>
              <LinkRow link={link} />
            </li>
          ))}
        </ul>
      ) : null}

      {(suffix.notes ?? []).map((note) => (
        <p key={note} className="mt-1.5 text-xs text-muted-foreground">
          {safeText(note)}
        </p>
      ))}

      {conflicts ? <ConflictsBlock base={suffix.dn} /> : null}
    </div>
  );
}

/**
 * Entries this server has marked as the losing side of a collision.
 *
 * A subtree search, so it is asked for rather than loaded with the rest. The
 * sentence about what this server does when two changes collide is shown
 * whatever the list holds: from a server that marks nothing, an empty list is
 * not good news, it is no news.
 */
function ConflictsBlock({ base }: { base: string }) {
  const conflicts = useMutation<ReplicationConflicts, ApiFailure>({
    mutationFn: async () =>
      unwrap(await api.GET("/replication/conflicts", { params: { query: { dn: base } } })),
  });

  return (
    <div className="mt-2">
      {!conflicts.data && !conflicts.isError ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => conflicts.mutate()}
          disabled={conflicts.isPending}
        >
          {conflicts.isPending ? <Loader2 className="animate-spin" /> : <TriangleAlert />}
          Look for conflicting entries
        </Button>
      ) : null}

      {conflicts.isError ? (
        <ErrorNote title="Conflicts could not be looked for" error={conflicts.error} />
      ) : null}

      {conflicts.data ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{safeText(conflicts.data.why)}</p>
          {conflicts.data.entries.length === 0 ? (
            <p className="text-xs">
              {conflicts.data.recorded
                ? "This server has marked nothing below here."
                : "Nothing to find here, which is not the same as nothing having collided."}
            </p>
          ) : (
            <ul className="space-y-1">
              {conflicts.data.entries.map((conflict) => (
                <li key={conflict.dn} className="rounded-md border px-2.5 py-1.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="warning">{conflictWords(conflict.kind)}</Badge>
                    <span className="font-dn [overflow-wrap:anywhere]">{safeText(conflict.dn)}</span>
                  </div>
                  {conflict.reason ? (
                    <div className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">
                      {safeText(conflict.reason)}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {conflicts.data.truncated ? (
            <p className="text-xs text-muted-foreground">
              There are more than one read returns, so this is not the whole list.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function conflictWords(kind: ReplicationConflicts["entries"][number]["kind"]): string {
  switch (kind) {
    case "naming":
      return "two entries claimed the same name";
    case "missing-parent":
      return "its real parent is missing";
    default:
      return "conflict";
  }
}

/**
 * What this server records about one entry's replication.
 *
 * The sibling of the access and policy buttons, and the answer to the
 * question those two cannot reach: has this change arrived on the other
 * server yet? Open the same entry there and compare the number.
 */
export function EntryReplicationButton({ dn }: { dn: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ActionTrigger
        icon={<Radio />}
        onSelect={() => setOpen(true)}
        title="This entry's change sequence, and whether the server has marked it as conflicting"
      >
        Replication
      </ActionTrigger>
      <EntryReplicationDialog dn={dn} open={open} onOpenChange={setOpen} />
    </>
  );
}

export function EntryReplicationDialog({
  dn,
  open,
  onOpenChange,
}: {
  dn: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const state = useQuery<EntryReplication, ApiFailure>({
    queryKey: ["replication-entry", dn],
    enabled: open,
    retry: false,
    queryFn: async () => unwrap(await api.GET("/replication/entry", { params: { query: { dn } } })),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>This entry, and replication</DialogTitle>
          <DialogDescription>
            <span className="font-dn">{safeText(dn)}</span>
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">

        {state.isPending ? (
          <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Reading what the server records about this entry.
          </p>
        ) : null}
        {state.isError ? <ErrorNote title="This could not be read" error={state.error} /> : null}

        {state.data ? (
          <div className="space-y-3">
            {state.data.conflict ? (
              <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-tint-foreground">
                <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                <span>
                  The server has marked this entry as the losing side of a collision{" "}
                  {safeText(state.data.conflict)}
                </span>
              </p>
            ) : null}

            <div className="rounded-md border p-3">
              <div className="text-sm font-medium">Last changed</div>
              {state.data.changed ? (
                <>
                  <p className="mt-0.5 text-sm">
                    {formatMoment(state.data.changed.at)}{" "}
                    <span className="text-muted-foreground">({ago(state.data.changed.at)})</span>
                    {state.data.changed.origin ? (
                      <span className="text-muted-foreground">
                        {" "}
                        by server {safeText(state.data.changed.origin)}
                      </span>
                    ) : null}
                  </p>
                  <code className="mt-0.5 block font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                    {safeText(state.data.changed.raw)}
                  </code>
                  {/* The method, in one line. Without it the number above is
                      a curiosity rather than an answer. */}
                  <p className="mt-1 text-xs text-muted-foreground">
                    Open this entry on the other server: the same value means the change has
                    arrived.
                  </p>
                </>
              ) : (
                <p className="mt-0.5 text-sm text-muted-foreground">
                  The server records nothing about when this entry last changed.
                </p>
              )}
            </div>

            {state.data.identity ? (
              <div className="rounded-md border p-3">
                <div className="text-sm font-medium">Identity</div>
                <code className="mt-0.5 block font-mono text-xs [overflow-wrap:anywhere]">
                  {safeText(state.data.identity)}
                </code>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Assigned by the server and kept through a rename, so it is how the same entry is
                  recognised on another server.
                </p>
              </div>
            ) : null}

            {(state.data.notes ?? []).map((note) => (
              <p key={note} className="rounded-md border p-3 text-xs text-muted-foreground">
                {safeText(note)}
              </p>
            ))}

            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-tint-foreground">
              {safeText(state.data.disclaimer)}
            </p>
          </div>
        ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CursorLine({ cursor }: { cursor: ReplicationCursor }) {
  return (
    <span className="flex flex-wrap items-baseline gap-1.5">
      <span className="text-muted-foreground">from server {safeText(cursor.origin)}:</span>
      <span className="font-medium">{formatMoment(cursor.at)}</span>
      <span className="text-muted-foreground">({ago(cursor.at)})</span>
      <code className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
        {safeText(cursor.raw)}
      </code>
    </span>
  );
}

function LinkRow({ link }: { link: ReplicationLink }) {
  const incoming = link.direction === "incoming";
  const Icon = incoming ? ArrowDownToLine : ArrowUpFromLine;
  return (
    <div className="rounded-md border px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Icon className="size-3.5 text-muted-foreground" />
        <span className="font-medium">{safeText(link.name)}</span>
        <span className="text-muted-foreground">{incoming ? "from" : "to"}</span>
        <span className="font-dn [overflow-wrap:anywhere]">{safeText(link.peer) || "unnamed"}</span>
        {link.transport ? <Badge variant="outline">{safeText(link.transport)}</Badge> : null}
        <StateBadge state={link.state} />
        {link.inProgress ? <Badge variant="outline">updating now</Badge> : null}
      </div>
      {link.bindDn ? (
        <div className="mt-0.5 text-xs text-muted-foreground">
          binds as <span className="font-dn">{safeText(link.bindDn)}</span>
        </div>
      ) : null}
      {link.status ? (
        <div className="mt-0.5 text-xs [overflow-wrap:anywhere]">{safeText(link.status)}</div>
      ) : null}
      {link.lastUpdate ? (
        <div className="mt-0.5 text-xs text-muted-foreground">
          last exchange {formatMoment(link.lastUpdate)} ({ago(link.lastUpdate)})
        </div>
      ) : null}
      {(link.notes ?? []).map((note) => (
        <div key={note} className="mt-0.5 text-xs text-muted-foreground">
          {safeText(note)}
        </div>
      ))}
    </div>
  );
}

function StateBadge({ state }: { state: ReplicationLink["state"] }) {
  switch (state) {
    case "ok":
      return <Badge variant="success">last exchange succeeded</Badge>;
    case "working":
      return <Badge variant="outline">in progress</Badge>;
    case "failing":
      return <Badge variant="warning">last exchange failed</Badge>;
    default:
      return <Badge variant="outline">no status recorded</Badge>;
  }
}

/** A moment in the reader's own zone, because a directory writes UTC and an
 * operator reads a clock on the wall. */
export function formatMoment(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return safeText(iso);
  return at.toLocaleString();
}

/** How long ago, in the words a person uses. Anything older than a day is
 * given in days: the exact hour stopped mattering a long time before that. */
export function ago(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const seconds = Math.round((now.getTime() - at.getTime()) / 1000);
  if (seconds < 0) return "in the future by this server's clock";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
