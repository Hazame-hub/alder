import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import {
  Loader2,
  Plus,
  Search as SearchIcon,
  Terminal,
  X,
} from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeRequest, SearchResponse, SearchResultEntry } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { EntryTable, type EntryTableHandle } from "@/components/entry-table";
import { BulkEditDialog } from "@/features/bulk-edit";
import { GroupMembersDialog, pickedFromRows } from "@/features/group-members";
import type { MembersOperation } from "@/lib/group-members";
import { ExportMenu } from "@/components/export-menu";
import { DownloadButton, LdifBlock } from "@/components/ldif-block";
import {
  buildFilter,
  isAttributeName,
  operators,
  type Clause,
} from "@/lib/filter-builder";
import { stageDeletions, type StageOutcome } from "@/lib/stage-deletes";
import {
  savedSearchFile,
  savedSearchFileName,
  showsOrigin,
  type CurrentSearch,
  type SavedSearchOrigin,
} from "@/lib/saved-search";
import { safeText } from "@/lib/display";
import { defaultLimit, maxLimit, nextPageSize, parseLimit } from "@/lib/search-limit";
import { joinPages, type SearchPage } from "@/lib/search-pages";
import { useDirectoryHealth } from "@/lib/directory-health";
import { cn } from "@/lib/utils";

type Scope = "base" | "one" | "sub";

/**
 * SearchPanel offers two ways to say the same thing: a builder for people who
 * do not write RFC 4515 by hand, and a raw filter box for people who do.
 *
 * The builder writes into the raw box rather than living in a parallel state,
 * so what runs is always the filter the user can see, and the builder is a
 * convenience rather than a second source of truth.
 */
export function SearchPanel({
  base,
  scope,
  filter,
  limit,
  attrs = [],
  cols = [],
  origin = null,
  readOnly,
  onChange,
  onOpenEntry,
  onReviewChangeset,
}: {
  base: string;
  scope: Scope;
  filter: string;
  limit: number;
  /** What to ask for, from the URL; empty asks for the page's own six. */
  attrs?: string[];
  /** Which columns to show, from the URL; empty lets the page choose. */
  cols?: string[];
  /** The saved search the page was opened from, if any. */
  origin?: SavedSearchOrigin | null;
  readOnly: boolean;
  /** Writes the search back into the URL, which is what makes it shareable. */
  onChange: (next: {
    base?: string;
    scope?: Scope;
    filter?: string;
    limit?: number;
  }) => void;
  onOpenEntry: (dn: string, forEdit?: boolean) => void;
  onReviewChangeset: () => void;
}) {
  // The boxes are local while they are being typed in: putting every keystroke
  // in the URL would fill the history with half-written filters. The location is
  // written when a search actually runs, which is also when it becomes worth
  // sharing.
  const [draftBase, setDraftBase] = useState(base);
  const [draftFilter, setDraftFilter] = useState(filter);
  // Text, not a number: an empty box is a box being retyped, and turning it
  // back into 100 under the cursor made "type a new limit" a select-all job.
  const [draftLimit, setDraftLimit] = useState(String(limit));
  const limitValue = parseLimit(draftLimit);

  // A location reached by back, forward or a pasted link has to land in the
  // boxes, or the page would show one search and have run another.
  useEffect(() => setDraftBase(base), [base]);
  useEffect(() => setDraftFilter(filter), [filter]);
  useEffect(() => setDraftLimit(String(limit)), [limit]);

  const current: CurrentSearch = { base, scope, filter, limit, attrs, cols };
  const fromFile = showsOrigin(origin, current) ? origin : null;
  const asked = attrs.length > 0 ? attrs : defaultAttributes;

  const queryKey = ["search", base, scope, filter, limit, asked.join(",")];
  const queryClient = useQueryClient();
  const search = useInfiniteQuery<
    SearchResponse,
    ApiFailure,
    InfiniteData<SearchResponse, SearchPage>,
    typeof queryKey,
    SearchPage
  >({
    queryKey,
    // Nothing runs without a base: an empty one searches the root DSE, which is
    // never what was meant.
    enabled: base !== "",
    // The first page is the limit the user chose. "Load more" continues the
    // same search from the server's paging cookie and appends what it
    // brings, rather than running the whole search again with a bigger
    // limit and throwing the rows already on screen away.
    initialPageParam: { size: limit },
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.entries.length, 0);
      if (!last.cookie || loaded >= maxLimit) return undefined;
      return { cookie: last.cookie, size: nextPageSize(loaded) };
    },
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.POST("/search", {
          body: {
            baseDn: base,
            scope,
            filter,
            limit: pageParam.size,
            // The page size is a wire detail; the limit is what the user chose.
            pageSize: Math.min(pageParam.size, 200),
            attributes: asked,
            cookie: pageParam.cookie,
          },
        }),
      ),
  });
  const data = useMemo(() => (search.data ? joinPages(search.data.pages) : undefined), [search.data]);

  // The Search button always asks the directory. With the same base, filter
  // and limit the address does not change, so nothing re-ran and the cached
  // answer stayed on screen -- as though fresh, after the directory had gone.
  const run = () => {
    const next = { base: draftBase, filter: draftFilter, limit: limitValue ?? defaultLimit, scope };
    if (next.base === base && next.filter === filter && next.limit === limit) {
      void queryClient.resetQueries({ queryKey, exact: true });
      return;
    }
    onChange(next);
  };

  return (
    <div className="screen-shell flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-3 border-b border-border p-5">
        {fromFile ? (
          // From the session's memory, never from the URL: a link cannot
          // claim to be a reviewed file. Edited, the search is an ordinary one.
          <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
            <span className="font-medium">
              Saved search <span className="font-dn">{safeText(fromFile.search.name)}</span>
            </span>
            {fromFile.search.title ? <span> — {safeText(fromFile.search.title)}</span> : null}
            <span className="text-muted-foreground">
              , from <span className="font-dn">{safeText(fromFile.folder)}/</span>
            </span>
            {fromFile.search.description ? (
              <p className="text-xs text-muted-foreground">{safeText(fromFile.search.description)}</p>
            ) : null}
          </div>
        ) : null}
        <div className="grid gap-3 md:grid-cols-[1fr_10rem_7rem]">
          <div className="space-y-1.5">
            <Label htmlFor="base">Search base</Label>
            <Input
              id="base"
              value={draftBase}
              className="font-dn"
              onChange={(e) => setDraftBase(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && run()}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="scope">Scope</Label>
            <Select value={scope} onValueChange={(v) => onChange({ scope: v as Scope })}>
              <SelectTrigger id="scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="base">This entry</SelectItem>
                <SelectItem value="one">One level</SelectItem>
                <SelectItem value="sub">Subtree</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="limit">Limit</Label>
            <Input
              id="limit"
              inputMode="numeric"
              value={draftLimit}
              aria-invalid={limitValue === null && draftLimit.trim() !== ""}
              aria-describedby="limit-hint"
              onChange={(e) => setDraftLimit(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && run()}
            />
            {/* Said, not done silently: what an empty or impossible limit
                becomes when the search runs. */}
            <p id="limit-hint" className="text-xs text-muted-foreground">
              {draftLimit.trim() === ""
                ? `Empty runs with ${defaultLimit}.`
                : limitValue === null
                  ? `1 to ${maxLimit}; this runs with ${defaultLimit}.`
                  : `Up to ${maxLimit}.`}
            </p>
          </div>
        </div>

        <Tabs defaultValue="raw">
          <TabsList>
            <TabsTrigger value="raw">Filter</TabsTrigger>
            <TabsTrigger value="builder">Builder</TabsTrigger>
          </TabsList>

          <TabsContent value="raw" className="pt-3">
            <div className="flex gap-2">
              <Input
                value={draftFilter}
                className="font-dn"
                aria-label="Search filter"
                placeholder="(objectClass=inetOrgPerson)"
                onChange={(e) => setDraftFilter(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && run()}
              />
              <Button onClick={run} disabled={search.isFetching}>
                {search.isFetching ? <Loader2 className="animate-spin" /> : <SearchIcon />}
                Search
              </Button>
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground">
              An RFC 4515 filter, parsed rather than pasted, so no value can
              change its structure. The address bar holds the search: the link
              runs it again.
            </p>
          </TabsContent>

          <TabsContent value="builder" className="pt-3">
            <FilterBuilder
              onApply={(f) => {
                setDraftFilter(f);
                onChange({ base: draftBase, filter: f, limit: limitValue ?? defaultLimit, scope });
              }}
            />
          </TabsContent>
        </Tabs>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {search.isError ? (
          <div className="p-4">
            <ErrorNote title="The search failed" error={search.error} />
          </div>
        ) : data ? (
          <Results
            data={data}
            fetchedAt={search.dataUpdatedAt}
            base={base}
            scope={scope}
            filter={filter}
            limit={limit}
            attrs={attrs}
            cols={cols}
            saveAs={{
              text: savedSearchFile(current, fromFile?.search.title),
              filename: savedSearchFileName(fromFile),
            }}
            readOnly={readOnly}
            onOpenEntry={onOpenEntry}
            onReviewChangeset={onReviewChangeset}
            loadingMore={search.isFetchingNextPage}
            nextPageSize={search.hasNextPage ? nextPageSize(data.entries.length) : undefined}
            onLoadMore={search.hasNextPage ? () => void search.fetchNextPage() : undefined}
          />
        ) : search.isFetching ? (
          <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Searching {base}
          </p>
        ) : (
          <p className="p-6 text-sm text-muted-foreground">
            Run a search to see results.
          </p>
        )}
      </div>
    </div>
  );
}

function Results({
  data,
  fetchedAt,
  base,
  scope,
  filter,
  limit,
  attrs,
  cols,
  saveAs,
  readOnly,
  onOpenEntry,
  onReviewChangeset,
  onLoadMore,
  nextPageSize: more,
  loadingMore,
}: {
  data: SearchResponse;
  /** When the directory gave this answer, as a time in milliseconds. */
  fetchedAt: number;
  base: string;
  scope: Scope;
  filter: string;
  limit: number;
  attrs: string[];
  cols: string[];
  /** The search as a .search.yaml file, for Save as file. */
  saveAs: { text: string; filename: string };
  /** Continues the same search for the next page; absent when there is no more to get. */
  onLoadMore?: () => void;
  /** How many entries the next page asks for. */
  nextPageSize?: number;
  loadingMore?: boolean;
  readOnly: boolean;
  onOpenEntry: (dn: string, forEdit?: boolean) => void;
  onReviewChangeset: () => void;
}) {
  const [staging, setStaging] = useState<StageOutcome | null>(null);
  const [showCommand, setShowCommand] = useState(false);
  const [editing, setEditing] = useState<SearchResultEntry[] | null>(null);
  const [membership, setMembership] = useState<{ rows: SearchResultEntry[]; op: MembersOperation } | null>(null);
  const [membersChange, setMembersChange] = useState<ChangeRequest | null>(null);
  // Load more keeps the keyboard where it was. The button stays focusable while
  // the longer answer comes back (aria-disabled, not disabled: a disabled
  // button that has focus hands it to <body>), and when the answer is the last
  // page the bar goes away, so focus moves to the first row it brought.
  const table = useRef<EntryTableHandle>(null);
  const loadedFrom = useRef<number | null>(null);
  useEffect(() => {
    const from = loadedFrom.current;
    if (from === null || loadingMore || data.entries.length <= from) return;
    loadedFrom.current = null;
    if (onLoadMore && document.activeElement?.closest("[data-load-more]")) return;
    table.current?.focusRow(from);
  }, [data.entries.length, loadingMore, onLoadMore]);
  // An answer from before the directory stopped answering is not today's
  // answer, and the header's badge is easy to miss from down here.
  const health = useDirectoryHealth();
  const outdated = health.kind === "unreachable" && health.at > fetchedAt;
  // The columns are the attributes that were asked for and that something
  // actually returned. A search spans object classes, so a fixed set would show
  // an email column over a page of organizational units.
  const columns = useMemo(() => {
    // Columns somebody chose, by the URL or a saved search, are shown as
    // chosen, filled or not: an empty column is an answer too.
    const chosen = cols.length > 0 ? cols : attrs.filter((a) => a.toLowerCase() !== "objectclass");
    if (chosen.length > 0) {
      return chosen.map((n) => ({ attribute: n, label: labels[n.toLowerCase()] ?? n }));
    }
    const present = new Set<string>();
    for (const entry of data.entries) {
      for (const a of entry.attributes ?? []) {
        const name = (a.name.split(";")[0] ?? a.name).toLowerCase();
        if (name !== "objectclass" && a.values.length > 0) present.add(name);
      }
    }
    return ["cn", "uid", "mail", "ou", "description"]
      .filter((n) => present.has(n))
      .map((n) => ({ attribute: n, label: labels[n] ?? n }));
  }, [data.entries, attrs, cols]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm">
        <span className="font-medium tabular-nums">
          {data.entries.length} {data.entries.length === 1 ? "entry" : "entries"}
        </span>
        {data.took ? <span className="text-muted-foreground">in {data.took}</span> : null}
        <span className="text-muted-foreground" title={new Date(fetchedAt).toLocaleString()}>
          as of {new Date(fetchedAt).toLocaleTimeString()}
        </span>
        {outdated ? (
          <Badge variant="warning" title="The directory has stopped answering since. Search again to ask it.">
            from before the directory stopped answering
          </Badge>
        ) : null}
        {data.truncated ? (
          <Badge variant="warning">
            truncated — there are more results than were returned
          </Badge>
        ) : null}
        {data.referrals?.length ? (
          <Badge variant="outline">
            {data.referrals.length} referral(s), not followed
          </Badge>
        ) : null}

        {/*
          The same search, as the command you would have typed. It sits beside
          the export because both answer "how do I take this away with me" —
          one as a file, one as something to paste into a runbook.
        */}
        {data.command ? (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto text-muted-foreground"
            title="Show the ldapsearch that runs this search"
            onClick={() => setShowCommand((v) => !v)}
          >
            <Terminal />
            {showCommand ? "Hide command" : "Command"}
          </Button>
        ) : null}

        {/*
          The same filter, base and scope the page ran, so the file is what is
          on screen rather than a subtree that happens to contain it. The
          export applies its own limit and says so in its header.
        */}
        {/*
          The search as a file for a project, rendered from what the page is
          running. Alder writes nothing into a project: the person commits
          it, and alder project validate checks it.
        */}
        <span className={data.command ? undefined : "ml-auto"} title="Download this search as a .search.yaml file for an Alder project">
          <DownloadButton text={saveAs.text} filename={saveAs.filename} label="Save as file" mime="application/yaml" />
        </span>
        <span>
          <ExportMenu
            dn={base}
            scope={scope}
            filter={filter}
            limit={Math.max(limit, data.entries.length)}
            label="Export these"
          />
        </span>
      </div>

      {showCommand && data.command ? (
        <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
          <LdifBlock text={data.command} language="shell" filename="search.sh" />
          <p className="text-xs text-muted-foreground">
            The filter as the server parsed it, which may differ from the box.{" "}
            <span className="font-dn">-W</span> prompts for the password, which
            is never written here.
          </p>
        </div>
      ) : null}

      {staging ? (
        <div
          className={cn(
            "flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm",
            staging.ok ? "bg-accent/40" : "bg-warning/10 text-warning-tint-foreground",
          )}
        >
          <span>{staging.message}</span>
          <Button size="sm" variant="outline" onClick={onReviewChangeset}>
            {staging.ok ? "Review the changeset" : "Open the changeset"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setStaging(null)}>
            Dismiss
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-hidden">
        <EntryTable
          ref={table}
          columns={columns}
          entries={data.entries}
          truncated={data.truncated}
          readOnly={readOnly}
          onOpen={onOpenEntry}
          onEdit={(dn) => onOpenEntry(dn, true)}
          onStageDeletes={(dns) => setStaging(stageDeletions(dns))}
          onEditAttribute={setEditing}
          onGroupMembership={(rows, op) => setMembership({ rows, op })}
          onExport={(dn) => {
            const params = new URLSearchParams({ dn, scope: "base" });
            window.location.href = "/api/v1/export/ldif?" + params.toString();
          }}
          empty={
            <div className="max-w-prose space-y-2">
              <p className="font-medium text-foreground">Nothing matched.</p>
              <p>
                The filter is valid and nothing under this base matches it, or
                this login may not see what does: a directory answers both the
                same way.
              </p>
            </div>
          }
        />
      </div>

      {onLoadMore ? (
        <div data-load-more className="flex shrink-0 items-center gap-3 border-t border-border px-4 py-2 text-sm">
          <span className="text-muted-foreground tabular-nums" aria-live="polite">
            Showing the first {data.entries.length}.
          </span>
          <Button
            size="sm"
            variant="outline"
            aria-disabled={loadingMore || undefined}
            aria-busy={loadingMore || undefined}
            className={cn(loadingMore && "cursor-wait opacity-70")}
            onClick={() => {
              if (loadingMore) return;
              loadedFrom.current = data.entries.length;
              onLoadMore();
            }}
          >
            {loadingMore ? <Loader2 className="animate-spin" /> : null}
            Load {more ?? defaultLimit} more
          </Button>
          <span className="text-xs text-muted-foreground">
            Continues the same search. The link still runs the first {limit}.
          </span>
        </div>
      ) : null}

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

/** What the page asks for when nothing says otherwise. */
const defaultAttributes = ["cn", "objectClass", "uid", "mail", "ou", "description"];

/** Headings for the attributes the results table asks for. */
const labels: Record<string, string> = {
  cn: "Name",
  uid: "User ID",
  mail: "Email",
  ou: "Unit",
  description: "Description",
};

function FilterBuilder({ onApply }: { onApply: (filter: string) => void }) {
  const [join, setJoin] = useState<"and" | "or">("and");
  const [clauses, setClauses] = useState<Clause[]>([
    { attribute: "objectClass", op: "eq", value: "inetOrgPerson" },
  ]);

  const build = () => buildFilter(join, clauses);

  const set = (i: number, patch: Partial<Clause>) =>
    setClauses((prev) => prev.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-sm">
        <span className="text-muted-foreground">Match</span>
        <Select value={join} onValueChange={(v) => setJoin(v as "and" | "or")}>
          <SelectTrigger className="w-28" aria-label="Match all or any of the conditions">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="and">all of</SelectItem>
            <SelectItem value="or">any of</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-muted-foreground">these conditions</span>
      </div>

      {clauses.map((clause, i) => {
        const needsValue = clause.op !== "present";
        return (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <Input
              value={clause.attribute}
              aria-label={`Condition ${i + 1} attribute`}
              placeholder="attribute"
              className={cn(
                "w-44 font-dn",
                clause.attribute.trim() !== "" && !isAttributeName(clause.attribute)
                  ? "border-destructive"
                  : undefined,
              )}
              aria-invalid={
                clause.attribute.trim() !== "" && !isAttributeName(clause.attribute)
              }
              title={
                clause.attribute.trim() !== "" && !isAttributeName(clause.attribute)
                  ? "Not an attribute name, so this condition is left out of the filter"
                  : undefined
              }
              onChange={(e) => set(i, { attribute: e.target.value })}
            />
            <Select value={clause.op} onValueChange={(v) => set(i, { op: v })}>
              <SelectTrigger className="w-36" aria-label={`Condition ${i + 1} operator`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {operators.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {needsValue ? (
              <Input
                value={clause.value}
                aria-label={`Condition ${i + 1} value`}
                placeholder="value"
                className="w-56 font-dn"
                onChange={(e) => set(i, { value: e.target.value })}
              />
            ) : null}
            {clauses.length > 1 ? (
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setClauses((prev) => prev.filter((_, j) => j !== i))}
                aria-label="Remove condition"
              >
                <X />
              </Button>
            ) : null}
          </div>
        );
      })}

      <div className="flex items-center gap-2 pt-1">
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            setClauses((prev) => [...prev, { attribute: "", op: "eq", value: "" }])
          }
        >
          <Plus />
          Condition
        </Button>
        <Button size="sm" onClick={() => onApply(build())}>
          Use this filter
        </Button>
        <code className="ml-auto truncate font-mono text-xs text-muted-foreground">
          {build()}
        </code>
      </div>
    </div>
  );
}
