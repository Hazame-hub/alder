import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Info, Loader2, RefreshCw, UserSearch } from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type {
  ApiFailure,
  ChangeRequest,
  ObjectView,
  ObjectViewColumn,
  ObjectViewId,
  SearchResultEntry,
} from "@/lib/api";
import { stageDeletions, type StageOutcome } from "@/lib/stage-deletes";
import { stageLocks } from "@/lib/stage-locks";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { EntryTable } from "@/components/entry-table";
import { BulkEditDialog } from "@/features/bulk-edit";
import { GroupMembersDialog, pickedFromRows } from "@/features/group-members";
import { MemberAuditDialog } from "@/features/member-audit";
import type { MembersOperation } from "@/lib/group-members";
import { ExportMenu } from "@/components/export-menu";
import { InventoryButton } from "@/features/inventory";
import { NewFromTemplateButton } from "@/features/template-create";
import { ColumnPicker } from "@/components/column-picker";
import { filledColumns } from "@/lib/column-fill";
import { safeText } from "@/lib/display";
import { narrowRows, serverNarrowFilter } from "@/lib/narrow";

/**
 * Users, groups and organizational units, as pages of their own.
 *
 * None of these is a thing the protocol has. Each is a search the server told
 * us how to run, over classes it told us it defines — see /views. The panel's
 * job is to run it, show the answer as a table, and never let the friendly
 * label be the only thing on screen: the filter it ran and the classes it means
 * by "user" are one click away on every page, because a view whose definition
 * is hidden is a view you cannot check.
 */

/** What a table asks for beyond its columns, so a row can be acted on. */
//
// The lock attributes are here for the same reason the entry header reads
// them: "which of these accounts cannot log in" is the question this view
// is opened for at 2am, and answering it from what has already been fetched
// costs nothing. Both servers' spellings, because a view does not know
// which server it is looking at.
const alwaysFetch = ["objectClass", "nsAccountLock", "pwdAccountLockedTime"];

/**
 * The Groups page's member count.
 *
 * "How big is this group" is the first thing asked of a list of groups, and
 * no attribute answers it. So the values are fetched with the page, counted
 * here, and dropped again: kept, they would make the filter box match every
 * group a person is in, which is not what typing a group's name asks.
 */
const memberAttrs = ["member", "uniqueMember", "memberUid"];
export const membersColumn: ObjectViewColumn = {
  // Underscores are not legal in an attribute name, so this cannot collide.
  attribute: "__members",
  label: "Members",
  desc: "Values of member, uniqueMember and memberUid, counted on this page.",
};

function counted(viewId: ObjectViewId, entries: SearchResultEntry[] | undefined): SearchResultEntry[] {
  return viewId === "groups" ? withMemberCount(entries ?? []) : (entries ?? []);
}

export function withMemberCount(entries: SearchResultEntry[]): SearchResultEntry[] {
  const wanted = new Set(memberAttrs.map((a) => a.toLowerCase()));
  return entries.map((e) => {
    let count = 0;
    const rest = (e.attributes ?? []).filter((a) => {
      if (!wanted.has((a.name.split(";")[0] ?? a.name).toLowerCase())) return true;
      count += a.values.length;
      return false;
    });
    return {
      ...e,
      attributes: [
        ...rest,
        {
          name: membersColumn.attribute,
          kind: { name: membersColumn.attribute, kind: "integer", known: false },
          values: [{ text: String(count) }],
        },
      ],
    };
  });
}

/**
 * The page a view loads when the URL does not say.
 *
 * It used to be the only answer, with no control anywhere — and once the export
 * and the playbook started taking the view's own limit, that silent 200 became
 * a cap on what you could take away, not just on what you could see. The search
 * page has had an editable Limit since it shipped; this is the same box, over
 * the same URL parameter, so a link reproduces the page either way.
 */
const defaultPageLimit = 200;

export function ObjectListPanel({
  viewId,
  namingContexts,
  readOnly,
  limit,
  onLimitChange,
  onOpenEntry,
  onReviewChangeset,
}: {
  viewId: ObjectViewId;
  namingContexts: string[];
  readOnly: boolean;
  /** From the URL, so a link to a bigger page is a link. */
  limit?: number;
  onLimitChange: (limit: number) => void;
  onOpenEntry: (dn: string, forEdit?: boolean) => void;
  onReviewChangeset: () => void;
}) {
  const pageLimit = limit ?? defaultPageLimit;

  const commitLimit = (raw: string) => {
    const next = Number(raw);
    if (Number.isFinite(next) && next > 0 && Math.trunc(next) !== pageLimit) {
      onLimitChange(Math.min(Math.trunc(next), 10000));
    }
  };
  const [base, setBase] = useState(namingContexts[0] ?? "");
  const [showDefinition, setShowDefinition] = useState(false);
  /*
   * The columns being shown, or null while the server's suggestion stands.
   *
   * Held per view and only for this tab, like everything else here: a stored
   * preference would be state on a server that has none, and the changeset
   * decision already settled that this application does not keep any.
   */
  const [chosen, setChosen] = useState<Record<string, ObjectViewColumn[]>>({});
  const [deleteChange, setDeleteChange] = useState<ChangeRequest | null>(null);
  const [staging, setStaging] = useState<StageOutcome | null>(null);
  const [editing, setEditing] = useState<SearchResultEntry[] | null>(null);
  const [membership, setMembership] = useState<{ rows: SearchResultEntry[]; op: MembersOperation } | null>(null);
  const [membersChange, setMembersChange] = useState<ChangeRequest | null>(null);
  const [narrow, setNarrow] = useState("");
  const [auditing, setAuditing] = useState(false);
  const [locking, setLocking] = useState(false);
  const queryClient = useQueryClient();

  // A connection change can leave the old base selected, which would search a
  // suffix this server does not hold.
  useEffect(() => {
    if (!namingContexts.includes(base)) setBase(namingContexts[0] ?? "");
  }, [namingContexts, base]);

  // A needle typed against one list means nothing against the next.
  useEffect(() => setNarrow(""), [viewId, base]);

  const views = useQuery({
    queryKey: ["views"],
    queryFn: async () => unwrap(await api.GET("/views")),
    staleTime: Infinity, // The schema does not change under a session.
  });

  const view = views.data?.views.find((v) => v.id === viewId);

  const attributeNames = (chosen[viewId] ?? view?.columns ?? []).map((c) => c.attribute);

  /*
   * "Load more" asks again with a bigger limit, rather than continuing from
   * the paging cookie the last answer ended with. A cookie belongs to the
   * search that made it, and a fresh request is a fresh search on both
   * servers: OpenLDAP answers a reused one with a protocol error. Asking
   * again costs the rows already shown, and is right on every server.
   */
  const [pages, setPages] = useState(1);
  useEffect(() => setPages(1), [viewId, base, pageLimit]);
  const wanted = Math.min(pageLimit * pages, 10000);

  const searchFor = (filter: string) => async () =>
    unwrap(
      await api.POST("/search", {
        body: {
          baseDn: base,
          scope: "sub",
          filter,
          limit: wanted,
          pageSize: Math.min(wanted, 500),
          // Whatever the columns need. A column chosen after the search ran
          // would otherwise show a dash for every row, which reads as "this
          // directory has no such value" rather than "nobody asked for it".
          attributes: [...alwaysFetch, ...(viewId === "groups" ? memberAttrs : []), ...attributeNames],
        },
      }),
    );

  const results = useQuery({
    // The chosen columns are part of the key: changing them changes what is
    // asked for, so the previous result is not the answer to the new question.
    queryKey: ["objects", viewId, base, view?.filter, wanted, attributeNames.join(",")],
    enabled: view !== undefined && base !== "",
    queryFn: searchFor(view?.filter ?? ""),
    // Loading more keeps the rows on screen while the bigger page comes.
    placeholderData: (previous, query) =>
      query?.queryKey[1] === viewId && query?.queryKey[2] === base ? previous : undefined,
  });
  const loaded = useMemo(() => counted(viewId, results.data?.entries), [results.data, viewId]);
  const truncated = results.data?.truncated ?? false;

  /*
   * The filter box, and who answers it.
   *
   * While everything the view holds is on screen, the rows already fetched
   * are narrowed here, which is instant and can match the word "locked".
   * Once the view has stopped at its limit that can only answer "not on this
   * page", and an audit created an account and then could not find it in
   * Users. So the directory is asked instead, with the word folded into the
   * view's own filter, a moment after typing stops.
   */
  const [needle, setNeedle] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setNeedle(narrow.trim()), 300);
    return () => clearTimeout(t);
  }, [narrow]);
  const serverFilter = truncated && view ? serverNarrowFilter(view.filter, needle) : null;
  const narrowed = useQuery({
    queryKey: ["objects", viewId, base, serverFilter, wanted, attributeNames.join(",")],
    enabled: serverFilter !== null && base !== "",
    queryFn: searchFor(serverFilter ?? ""),
  });
  const byServer = serverFilter !== null && narrowed.data !== undefined;
  const rows = useMemo(
    () => (byServer ? counted(viewId, narrowed.data?.entries) : narrowRows(loaded, narrow)),
    [byServer, narrowed.data, loaded, narrow, viewId],
  );
  const searchingServer =
    truncated && narrow.trim() !== "" && (needle !== narrow.trim() || narrowed.isFetching);
  const activeTruncated = byServer ? (narrowed.data?.truncated ?? false) : truncated;
  const canLoadMore = activeTruncated && wanted < 10000;
  const loadingMore = (byServer ? narrowed : results).isFetching && pages > 1;

  if (views.isPending) {
    return (
      <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Working out what this directory calls things…
      </div>
    );
  }
  if (views.isError) {
    return (
      <div className="p-6">
        <ErrorNote
          title="The schema could not be read"
          error={views.error as ApiFailure}
        />
      </div>
    );
  }

  // A view is absent when the server defines none of the classes it anchors on.
  if (!view) {
    return <NoSuchView viewId={viewId} />;
  }

  const stageDeletes = (dns: string[]) => setStaging(stageDeletions(dns));
  // Each account's lock is the one its own policy report offers, because
  // which attribute locks -- and whether the server would enforce it --
  // depends on the server and on the policy in force for that account.
  const lockAccounts = async (dns: string[]) => {
    setLocking(true);
    try {
      setStaging(
        await stageLocks(dns, (dn) =>
          queryClient.fetchQuery({
            queryKey: ["policy", dn],
            staleTime: 0,
            retry: false,
            queryFn: async () => unwrap(await api.GET("/policy", { params: { query: { dn } } })),
          }),
        ),
      );
    } finally {
      setLocking(false);
    }
  };

  // The server's suggestion, less what this directory leaves empty on most
  // rows; a column the user chose is shown whatever it holds.
  const columns = chosen[viewId] ?? filledColumns(view.columns, loaded);
  return (
    <div className="screen-shell flex h-full min-h-0 flex-col">
      <header className="shrink-0 border-b border-border px-5 py-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="text-xl font-semibold tracking-tight">{view.label}</h2>
          {view.description ? (
            <span className="text-sm text-muted-foreground">{view.description}</span>
          ) : null}

          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => setShowDefinition((v) => !v)}
            aria-expanded={showDefinition}
          >
            <Info />
            How this is built
          </Button>

          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {namingContexts.length > 1 ? (
              <>
                <Label htmlFor="objects-base" className="text-xs text-muted-foreground">
                  Under
                </Label>
                <Select value={base} onValueChange={setBase}>
                  <SelectTrigger id="objects-base" className="w-72 max-w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {namingContexts.map((ctx) => (
                      <SelectItem key={ctx} value={ctx}>
                        {ctx}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            ) : (
              <span className="font-dn text-xs text-muted-foreground">{safeText(base)}</span>
            )}
            <div className="flex items-center gap-1.5">
              <Label htmlFor="objects-limit" className="text-xs text-muted-foreground">
                Limit
              </Label>
              <Input
                id="objects-limit"
                type="number"
                min={1}
                max={10000}
                className="h-8 w-24"
                defaultValue={pageLimit}
                // Committed on blur or Enter rather than on every keystroke:
                // this one goes in the URL, and a half-typed number there is a
                // history entry nobody wanted and a search nobody asked for.
                onBlur={(e) => commitLimit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitLimit(e.currentTarget.value);
                }}
              />
            </div>
            <ColumnPicker
              available={view.permittedColumns ?? view.columns}
              chosen={columns}
              onChange={(next) => setChosen((prev) => ({ ...prev, [viewId]: next }))}
              onReset={
                chosen[viewId]
                  ? () =>
                      setChosen((prev) => {
                        const next = { ...prev };
                        delete next[viewId];
                        return next;
                      })
                  : undefined
              }
            />
            {readOnly ? null : (
              <NewFromTemplateButton
                view={viewId}
                defaultParent={base}
                onReviewChangeset={onReviewChangeset}
                onCreated={(dn) => {
                  void results.refetch();
                  onOpenEntry(dn);
                }}
              />
            )}
            {viewId === "groups" ? (
              <Button variant="outline" size="sm" onClick={() => setAuditing(true)}>
                <UserSearch />
                Check membership
              </Button>
            ) : null}
            <InventoryButton base={base} />
            <ExportMenu
              dn={base}
              scope="sub"
              filter={view.filter}
              limit={wanted}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Run the search again"
              onClick={() => void results.refetch()}
            >
              <RefreshCw className={results.isFetching ? "animate-spin" : undefined} />
            </Button>
          </div>
        </div>

        {showDefinition ? <ViewDefinition view={view} base={base} /> : null}

        {staging ? (
          <div
            className={cn(
              "mt-3 flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm",
              staging.ok
                ? "border-border bg-accent/40"
                : "border-warning/40 bg-warning/10 text-warning-tint-foreground",
            )}
          >
            <span>{staging.message}</span>
            {staging.ok ? (
              <Button size="sm" variant="outline" onClick={onReviewChangeset}>
                Review the changeset
              </Button>
            ) : (
              <Button size="sm" variant="outline" onClick={onReviewChangeset}>
                Open the changeset
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setStaging(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 overflow-hidden">
        {results.isPending && results.fetchStatus !== "idle" ? (
          <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Searching {base}
          </div>
        ) : results.isError ? (
          <div className="p-6">
            <ErrorNote
              title={`The ${view.label.toLowerCase()} could not be listed`}
              error={results.error as ApiFailure}
            />
          </div>
        ) : results.data ? (
          <div className="flex h-full min-h-0 flex-col">
            <ResultSummary
              count={loaded.length}
              shown={rows.length}
              narrow={narrow}
              onNarrow={setNarrow}
              truncated={activeTruncated}
              took={results.data.took}
              byServer={byServer}
              searching={searchingServer}
            />
            {serverFilter !== null && narrowed.isError ? (
              <div className="shrink-0 px-4 pt-2">
                <ErrorNote
                  title="The directory could not be asked for that"
                  error={narrowed.error as ApiFailure}
                />
              </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-hidden">
              <EntryTable
                columns={viewId === "groups" ? [...columns, membersColumn] : columns}
                entries={rows}
                truncated={activeTruncated}
                readOnly={readOnly}
                onOpen={onOpenEntry}
                onEdit={(dn) => onOpenEntry(dn, true)}
                onExport={(dn) => {
                  const params = new URLSearchParams({ dn, scope: "base" });
                  window.location.href = `/api/v1/export/ldif?${params.toString()}`;
                }}
                onDelete={(dn) => setDeleteChange({ dn, type: "delete" })}
                onStageDeletes={stageDeletes}
                onEditAttribute={setEditing}
                onGroupMembership={(rows, op) => setMembership({ rows, op })}
                onLockAccounts={viewId === "users" ? (dns) => void lockAccounts(dns) : undefined}
                lockingAccounts={locking}
                empty={
                  // "No users under this suffix" is a false statement when a
                  // filter is what emptied the table. The search found some;
                  // the needle did not.
                  narrow.trim() !== "" ? (
                    <NothingMatches
                      narrow={narrow}
                      count={loaded.length}
                      byServer={serverFilter !== null}
                      searching={searchingServer}
                      onClear={() => setNarrow("")}
                    />
                  ) : (
                    <EmptyResult view={view} base={base} />
                  )
                }
              />
            </div>
            {canLoadMore ? (
              <div className="flex shrink-0 items-center justify-center gap-3 border-t border-border px-4 py-2 text-sm">
                <span className="text-muted-foreground tabular-nums">
                  {rows.length} shown, and the directory holds more
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={loadingMore}
                  onClick={() => setPages((n) => n + 1)}
                >
                  {loadingMore ? <Loader2 className="animate-spin" /> : null}
                  Load {Math.min(pageLimit, 10000 - wanted)} more
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <ChangeDialog
        change={deleteChange}
        open={deleteChange !== null}
        onOpenChange={(open) => !open && setDeleteChange(null)}
        title="Delete this entry"
        destructive
        onApplied={() => void results.refetch()}
      />

      <MemberAuditDialog
        open={auditing}
        onOpenChange={setAuditing}
        base={base}
        readOnly={readOnly}
        onOpenEntry={(dn) => {
          setAuditing(false);
          onOpenEntry(dn);
        }}
        onStaged={setStaging}
      />

      <BulkEditDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        entries={editing ?? []}
        onStaged={setStaging}
      />

      <GroupMembersDialog
        open={membership !== null}
        onOpenChange={(open) => !open && setMembership(null)}
        op={membership?.op ?? "add"}
        preset={membership ? pickedFromRows(membership.rows) : undefined}
        onReview={setMembersChange}
      />
      <ChangeDialog
        change={membersChange}
        open={membersChange !== null}
        onOpenChange={(open) => !open && setMembersChange(null)}
        title={membersChange?.mods?.[0]?.op === "delete" ? "Remove from the group" : "Add to the group"}
      />
    </div>
  );
}

/**
 * What the view actually ran.
 *
 * The filter is shown verbatim so it can be copied into the search page and
 * changed, which is the escape hatch that makes the friendly page safe: nothing
 * here is reachable only through this page.
 */
function ViewDefinition({ view, base }: { view: ObjectView; base: string }) {
  return (
    <div className="mt-3 space-y-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-sm">
      <p className="text-muted-foreground">
        A subtree search under <span className="font-dn">{safeText(base)}</span>, matching
        any entry that carries{" "}
        {view.anchors.length === 1 ? "the class" : "one of the classes"}{" "}
        {view.anchors.map((a, i) => (
          <span key={a}>
            {i > 0 ? ", " : ""}
            <span className="font-dn text-foreground">{safeText(a)}</span>
          </span>
        ))}
        . A class of your own that inherits from{" "}
        {view.anchors.length === 1 ? "it" : "one of them"} is matched too, without
        being named: an entry carries its superclasses in its own objectClass.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs uppercase tracking-wide text-muted-foreground">
          Filter
        </span>
        <code className="rounded bg-background px-1.5 py-0.5 font-mono text-xs">
          {view.filter}
        </code>
      </div>
      <p className="text-xs text-muted-foreground">
        The columns are the attributes the matched classes permit, so a directory
        without them shows no empty column rather than a blank one.
      </p>
    </div>
  );
}

function ResultSummary({
  count,
  shown,
  narrow,
  onNarrow,
  truncated,
  took,
  byServer,
  searching,
}: {
  count: number;
  shown: number;
  narrow: string;
  onNarrow: (value: string) => void;
  truncated: boolean;
  took?: string;
  /** The rows are the directory's answer to the filter, not a narrowing. */
  byServer: boolean;
  searching: boolean;
}) {
  const filtering = narrow.trim() !== "";
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-1.5 text-sm">
      <span className="font-medium tabular-nums">
        {byServer
          ? `${shown} matching`
          : filtering
            ? `${shown} of ${count} ${count === 1 ? "entry" : "entries"}`
            : `${count} ${count === 1 ? "entry" : "entries"}`}
        {/* "1 of 200 entry" is wrong: in that phrasing the noun agrees with
            the total, not with what survived the filter. */}
      </span>
      {byServer ? (
        <span className="text-muted-foreground">found by the directory</span>
      ) : took ? (
        <span className="text-muted-foreground">in {took}</span>
      ) : null}
      {searching ? (
        <span className="flex items-center gap-1 text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          asking the directory
        </span>
      ) : null}
      {truncated ? (
        <Badge variant="warning">there are more than these</Badge>
      ) : null}
      {/*
       * Deliberately at the end of the count, not above the table: it filters
       * the rows the count is counting, and saying "12 of 200" next to the box
       * that did it is the whole explanation.
       */}
      <div className="ml-auto flex items-center gap-2">
        <Label htmlFor="narrow-rows" className="sr-only">
          Filter these rows
        </Label>
        <Input
          id="narrow-rows"
          value={narrow}
          onChange={(e) => onNarrow(e.target.value)}
          placeholder="Filter these rows…"
          className="h-7 w-56 text-sm"
          autoComplete="off"
          spellCheck={false}
        />
        {filtering ? (
          <Button size="sm" variant="ghost" className="h-7" onClick={() => onNarrow("")}>
            Clear
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function NothingMatches({
  narrow,
  count,
  byServer,
  searching,
  onClear,
}: {
  narrow: string;
  count: number;
  byServer: boolean;
  searching: boolean;
  onClear: () => void;
}) {
  if (searching) {
    return (
      <p className="flex items-center gap-2">
        <Loader2 className="size-4 animate-spin" />
        Asking the directory for <span className="font-dn">{safeText(narrow)}</span>…
      </p>
    );
  }
  return (
    <div className="max-w-prose space-y-2">
      {byServer ? (
        <>
          <p className="font-medium text-foreground">
            Nothing in this view matches <span className="font-dn">{safeText(narrow)}</span>.
          </p>
          <p>
            The directory was asked, in the user ID, name, email, unit and
            description, so this is its answer and not only this page&apos;s.
            Entries this session cannot read are not among the results.
          </p>
        </>
      ) : (
        <>
          <p className="font-medium text-foreground">
            None of the {count} {count === 1 ? "entry" : "entries"} matches{" "}
            <span className="font-dn">{safeText(narrow)}</span>.
          </p>
          <p>These are all the entries this view holds, so nothing further down was missed.</p>
        </>
      )}
      <Button size="sm" variant="outline" onClick={onClear}>
        Clear the filter
      </Button>
    </div>
  );
}

function EmptyResult({ view, base }: { view: ObjectView; base: string }) {
  return (
    <div className="max-w-prose space-y-2">
      <p className="font-medium text-foreground">
        No {view.label.toLowerCase()} under this suffix.
      </p>
      <p>
        The search ran and the filter was valid — <span className="font-dn">{safeText(base)}</span>{" "}
        simply holds no entry carrying{" "}
        {view.anchors.length === 1 ? "" : "any of "}
        {view.anchors.join(", ")}.
      </p>
      <p>
        If you expected some, the usual causes are a different suffix, or a bind
        identity that is not allowed to read them — a directory returns "nothing
        matched" and "you may not see these" identically.
      </p>
    </div>
  );
}

function NoSuchView({ viewId }: { viewId: ObjectViewId }) {
  const noun =
    viewId === "users" ? "users" : viewId === "groups" ? "groups" : "organizational units";
  return (
    <div className="max-w-prose space-y-2 p-8 text-sm text-muted-foreground">
      <p className="font-medium text-foreground">
        This directory has no {noun} view.
      </p>
      <p>
        Alder builds each view from the schema the server published, and this one
        publishes none of the classes a {noun} view is anchored on. Rather than
        show a page that could only ever be empty, it is not offered.
      </p>
      <p>
        The schema browser lists what this server does define, and the search
        page will run any filter you write over it.
      </p>
    </div>
  );
}
