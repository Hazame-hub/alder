import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  Copy,
  Eye,
  FileDown,
  Loader2,
  Lock,
  MoreVertical,
  Pencil,
  PenLine,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";
import type { SearchResultEntry } from "@/lib/api";
import { displayText, rdnOf } from "@/lib/values";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { safeText } from "@/lib/display";
import { looksLocked } from "@/lib/locked";

/**
 * The table half of the browser.
 *
 * A tree is the right shape for a directory's structure and the wrong shape for
 * a flat container holding four thousand people. This renders the same entries
 * as rows, with the attributes worth comparing as columns.
 *
 * Two things it deliberately does not do. It does not fetch: it renders the
 * page it is handed, so the paging rules that apply everywhere else apply here
 * unchanged. And it does not pretend the sort is a server-side one — the
 * ordering is over the rows actually loaded, and the header says so whenever
 * the result was cut short, because a "first alphabetically" that is really
 * "first alphabetically out of the hundred that arrived" is a lie a table
 * tells very convincingly.
 */

export type EntryTableColumn = {
  attribute: string;
  label: string;
  desc?: string;
};

/** What a page holding the table can ask of it. */
export type EntryTableHandle = {
  /** Bring a row into view, by its position in the table, and focus its entry link. */
  focusRow: (index: number) => void;
};

export type EntryTableProps = {
  /** For focusRow; React 19 passes a ref as an ordinary prop. */
  ref?: React.Ref<EntryTableHandle>;
  columns: EntryTableColumn[];
  entries: SearchResultEntry[];
  /** True when the search stopped early. Drives the caveat on the sort. */
  truncated?: boolean;
  readOnly?: boolean;
  /** Shown when there are no entries at all. */
  empty?: React.ReactNode;
  onOpen: (dn: string) => void;
  onEdit?: (dn: string) => void;
  onDelete?: (dn: string) => void;
  onExport?: (dn: string) => void;
  /** Offered only when given; receives every selected DN. */
  onStageDeletes?: (dns: string[]) => void;
  /**
   * Offered only when given; receives every selected row as the table holds
   * it, since the rows' object classes decide which attributes are offered.
   */
  onEditAttribute?: (entries: SearchResultEntry[]) => void;
  /**
   * Offered only when given: adds the selected rows to one group, or removes
   * them from it, as one change to that group.
   */
  onGroupMembership?: (entries: SearchResultEntry[], op: "add" | "remove") => void;
  /**
   * Offered only when given: stages a lock for each selected account, each
   * the change that account's own policy report offers.
   */
  onLockAccounts?: (dns: string[]) => void;
  /** The locks are being read; the button waits. */
  lockingAccounts?: boolean;
};

type Sort = { key: string; dir: "asc" | "desc" } | null;

/**
 * The DN column's sort key.
 *
 * Underscores are not legal in an attribute type name — RFC 4512 allows only
 * letters, digits and hyphens — so this cannot collide with a column.
 */
const dnKey = "__dn";

export function EntryTable({
  ref,
  columns,
  entries,
  truncated,
  readOnly,
  empty,
  onOpen,
  onEdit,
  onDelete,
  onExport,
  onStageDeletes,
  onEditAttribute,
  onGroupMembership,
  onLockAccounts,
  lockingAccounts,
}: EntryTableProps) {
  const [sort, setSort] = useState<Sort>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const rows = useMemo(() => sortRows(entries, sort), [entries, sort]);
  // The row whose controls are in the tab order. Every other row's are
  // reached with the arrow keys, so a 350-row result is three tab stops
  // rather than a thousand and fifty.
  const [activeRow, setActiveRow] = useState(0);

  const toggleSort = (key: string) =>
    setSort((prev) => {
      if (prev?.key !== key) return { key, dir: "asc" };
      if (prev.dir === "asc") return { key, dir: "desc" };
      // Third click clears it, so the server's own order is reachable again.
      return null;
    });

  const toggleRow = (dn: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(dn)) next.delete(dn);
      else next.add(dn);
      return next;
    });

  const allOnPage = rows.length > 0 && rows.every((e) => selected.has(e.dn));
  const someOnPage = rows.some((e) => selected.has(e.dn));

  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPage) rows.forEach((e) => next.delete(e.dn));
      else rows.forEach((e) => next.add(e.dn));
      return next;
    });

  const selectable =
    (onStageDeletes !== undefined ||
      onEditAttribute !== undefined ||
      onGroupMembership !== undefined ||
      onLockAccounts !== undefined) &&
    readOnly !== true;

  // Only the rows near the scroll position are in the document. A search
  // that has been continued to a few thousand entries rendered every one of
  // them, which made each keystroke and each scroll wait on the whole table.
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 0 });
  const [rowHeight, setRowHeight] = useState(estimatedRowHeight);
  const windowed = rows.length > windowFrom;
  const range = windowed
    ? windowRange(view.top, view.height, rowHeight, rows.length)
    : { start: 0, end: rows.length };
  // The row in the tab order has to be one that is in the document, or Tab
  // would step over the table. When it has scrolled away, the first row on
  // screen stands in for it until the arrows move again.
  const tabRow = Math.min(
    activeRow >= range.start && activeRow < range.end ? activeRow : range.start,
    Math.max(rows.length - 1, 0),
  );

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !windowed) return;
    const measure = () => setView({ top: el.scrollTop, height: el.clientHeight });
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [windowed]);

  // The rows' real height, from the rows on screen, so the space standing in
  // for the rest is about the size they would be.
  useLayoutEffect(() => {
    if (!windowed) return;
    const body = scroller.current?.querySelector("tbody");
    const real = Array.from(body?.querySelectorAll<HTMLTableRowElement>("tr[data-row]") ?? []);
    const total = real.reduce((sum, tr) => sum + tr.getBoundingClientRect().height, 0);
    if (real.length === 0 || total <= 0) return;
    const measured = total / real.length;
    // Settles: a change under a pixel is noise, and following it would
    // re-render on every scroll for nothing.
    if (Math.abs(measured - rowHeight) >= 1) setRowHeight(measured);
  }, [windowed, rowHeight, range.start, range.end, rows]);

  // A row to focus once it has been rendered, with the column to focus in it.
  const pendingFocus = useRef<{ index: number; column: number } | null>(null);
  const [, setFocusTick] = useState(0);
  useEffect(() => {
    const want = pendingFocus.current;
    if (!want) return;
    const row = scroller.current?.querySelector<HTMLTableRowElement>(`tr[data-row="${want.index}"]`);
    if (!row) return;
    pendingFocus.current = null;
    const control =
      row.children[want.column]?.querySelector<HTMLElement>("button, a, [role=checkbox]") ??
      row.querySelector<HTMLElement>("td button:not([role=checkbox])");
    control?.focus();
  });

  const reveal = useCallback(
    (index: number, column: number) => {
      pendingFocus.current = { index, column };
      setActiveRow(index);
      const el = scroller.current;
      if (el && windowed) {
        const at = index * rowHeight;
        const header = el.querySelector("thead")?.getBoundingClientRect().height ?? 0;
        if (at < el.scrollTop) el.scrollTop = at;
        else if (at + rowHeight > el.scrollTop + el.clientHeight - header) {
          el.scrollTop = at + rowHeight - el.clientHeight + header;
        }
        setView({ top: el.scrollTop, height: el.clientHeight });
      }
      setFocusTick((n) => n + 1);
    },
    [windowed, rowHeight],
  );

  useImperativeHandle(ref, () => ({ focusRow: (index: number) => reveal(index, -1) }), [reveal]);

  /**
   * Up and Down move to the same control in the next or previous row; Home
   * and End to the first and last row. A key that a control uses itself --
   * an open menu, a checkbox's Space -- never reaches here with these names.
   *
   * By position in the whole result, not in the document: the row it moves
   * to may not be rendered yet, so it is scrolled to and focused once it is.
   */
  const moveBetweenRows = (e: React.KeyboardEvent<HTMLTableSectionElement>) => {
    const target = e.target as HTMLElement;
    const cell = target.closest("td");
    const row = cell?.parentElement;
    if (e.defaultPrevented || !cell || !row || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const index = Number(row.getAttribute("data-row"));
    if (!Number.isInteger(index)) return;
    const next = rowStep(e.key, index, rows.length);
    if (next === null) return;
    e.preventDefault();
    reveal(next, Array.from(row.children).indexOf(cell));
  };

  if (entries.length === 0) {
    return <div className="p-6 text-sm text-muted-foreground">{empty}</div>;
  }

  return (
    // h-full, not just flex-col: the scrolling happens in the div below, and a
    // child that sizes to its content gives that div no height to scroll
    // within. Without it the table renders all 200 rows and clips the ones past
    // the fold, with no scrollbar and no way to reach them.
    <div className="flex h-full min-h-0 flex-col">
      {selectable && selected.size > 0 ? (
        <div className="flex flex-wrap items-center gap-3 border-b border-border bg-accent/40 px-3 py-2 text-sm">
          <span className="font-medium tabular-nums">
            {selected.size} selected
          </span>
          {onEditAttribute ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                // In the table's order, which is the order they are staged in.
                onEditAttribute(rows.filter((e) => selected.has(e.dn)));
                setSelected(new Set());
              }}
            >
              <PenLine />
              Edit an attribute…
            </Button>
          ) : null}
          {onGroupMembership ? (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onGroupMembership(rows.filter((e) => selected.has(e.dn)), "add");
                  setSelected(new Set());
                }}
              >
                <UserPlus />
                Add to a group…
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onGroupMembership(rows.filter((e) => selected.has(e.dn)), "remove");
                  setSelected(new Set());
                }}
              >
                <UserMinus />
                Remove from a group…
              </Button>
            </>
          ) : null}
          {onLockAccounts ? (
            <Button
              size="sm"
              variant="outline"
              disabled={lockingAccounts}
              title="Stage the change that locks each selected account, as each account's server and policy require"
              onClick={() => {
                onLockAccounts(rows.filter((e) => selected.has(e.dn)).map((e) => e.dn));
                setSelected(new Set());
              }}
            >
              {lockingAccounts ? <Loader2 className="animate-spin" /> : <Lock />}
              Stage {selected.size === 1 ? "lock" : "locks"}
            </Button>
          ) : null}
          {onStageDeletes ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                onStageDeletes([...selected]);
                setSelected(new Set());
              }}
            >
              <Trash2 />
              Stage {selected.size === 1 ? "deletion" : "deletions"}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
          <span className="text-xs text-muted-foreground">
            Staged, not applied. The changeset shows every change as one LDIF
            document before anything is sent.
          </span>
        </div>
      ) : null}

      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-auto"
        onScroll={
          windowed
            ? (e) => {
                const el = e.currentTarget;
                setView({ top: el.scrollTop, height: el.clientHeight });
              }
            : undefined
        }
      >
        {/* aria-rowcount and aria-rowindex say how many rows there are and
            where each one sits, because only those near the scroll position
            are in the document. */}
        <table className="w-full border-collapse text-sm" aria-rowcount={rows.length + 1}>
          <caption className="sr-only">
            {rows.length} {rows.length === 1 ? "entry" : "entries"}. Tab reaches one row;
            the Up and Down arrows move between rows.
          </caption>
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="border-b border-border text-left" aria-rowindex={1}>
              {selectable ? (
                <th className="w-9 px-3 py-2">
                  <Checkbox
                    checked={allOnPage ? true : someOnPage ? "indeterminate" : false}
                    onCheckedChange={toggleAll}
                    aria-label="Select every row listed"
                  />
                </th>
              ) : null}

              <SortHeader
                label="Entry"
                attribute="dn"
                sortKey={dnKey}
                sort={sort}
                onSort={toggleSort}
              />
              {columns.map((col) => (
                <SortHeader
                  key={col.attribute}
                  label={col.label}
                  attribute={col.attribute}
                  desc={col.desc}
                  sortKey={col.attribute}
                  sort={sort}
                  onSort={toggleSort}
                />
              ))}
              <th className="w-9 px-2 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>

          <tbody onKeyDown={moveBetweenRows}>
            {range.start > 0 ? (
              <tr aria-hidden="true" style={{ height: range.start * rowHeight }}>
                <td colSpan={columns.length + (selectable ? 3 : 2)} />
              </tr>
            ) : null}
            {rows.slice(range.start, range.end).map((entry, offset) => {
              const rowIndex = range.start + offset;
              const isSelected = selected.has(entry.dn);
              const tabIndex = rowIndex === tabRow ? 0 : -1;
              return (
                <tr
                  key={entry.dn}
                  data-row={rowIndex}
                  aria-rowindex={rowIndex + 2}
                  onFocus={() => setActiveRow(rowIndex)}
                  className={cn(
                    "border-b border-border/60 transition-colors hover:bg-accent/50",
                    isSelected && "bg-primary/8",
                  )}
                >
                  {selectable ? (
                    <td className="px-3 py-1.5 align-middle">
                      <Checkbox
                        checked={isSelected}
                        onCheckedChange={() => toggleRow(entry.dn)}
                        aria-label={`Select ${entry.dn}`}
                        tabIndex={tabIndex}
                      />
                    </td>
                  ) : null}

                  <td className="max-w-md px-3 py-1.5 align-middle">
                    <button
                      type="button"
                      className="block max-w-full truncate text-left font-dn font-medium hover:underline"
                      title={safeText(entry.dn)}
                      onClick={() => onOpen(entry.dn)}
                      tabIndex={tabIndex}
                    >
                      {safeText(entry.rdn ?? rdnOf(entry.dn))}
                    </button>
                    <span
                      className="block max-w-full truncate font-dn text-xs text-muted-foreground"
                      title={safeText(entry.dn)}
                    >
                      {safeText(entry.dn)}
                    </span>
                    {/*
                     * Beside the name rather than in a column of its own: a
                     * column is off the right edge of a laptop once four
                     * attributes are chosen, and "this account cannot log in"
                     * is not a fact to put behind a horizontal scrollbar.
                     * Costs no request -- the lock attributes come back with
                     * the search.
                     */}
                    {looksLocked(entry.attributes ?? []) ? (
                      <Badge variant="destructive" className="mt-0.5">
                        locked
                      </Badge>
                    ) : null}
                  </td>

                  {columns.map((col) => (
                    <td
                      key={col.attribute}
                      className="max-w-56 truncate px-3 py-1.5 align-middle"
                      title={cellTitle(entry, col.attribute)}
                    >
                      {cellText(entry, col.attribute)}
                    </td>
                  ))}

                  <td className="px-2 py-1.5 align-middle">
                    <RowMenu
                      dn={entry.dn}
                      readOnly={readOnly}
                      onOpen={onOpen}
                      onEdit={onEdit}
                      onDelete={onDelete}
                      onExport={onExport}
                      tabIndex={tabIndex}
                    />
                  </td>
                </tr>
              );
            })}
            {range.end < rows.length ? (
              <tr aria-hidden="true" style={{ height: (rows.length - range.end) * rowHeight }}>
                <td colSpan={columns.length + (selectable ? 3 : 2)} />
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {sort && truncated ? (
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          Sorted over the {entries.length} entries that were returned, not over
          the whole directory — the search stopped early. Narrow the filter to
          sort something complete.
        </p>
      ) : null}
    </div>
  );
}

function SortHeader({
  label,
  attribute,
  desc,
  sortKey,
  sort,
  onSort,
}: {
  label: string;
  attribute: string;
  desc?: string;
  sortKey: string;
  sort: Sort;
  onSort: (key: string) => void;
}) {
  const active = sort?.key === sortKey;
  const Icon = !active ? ChevronsUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    // aria-sort belongs to the header cell, not the button in it: on a
    // button it is an attribute the role does not allow, and screen readers
    // ignore it there.
    <th
      className="px-3 py-1.5 font-medium"
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        className="group flex w-full flex-col items-start gap-0 text-left"
        onClick={() => onSort(sortKey)}
        title={desc ?? undefined}
      >
        <span className="flex items-center gap-1">
          {label}
          <Icon
            className={cn(
              "size-3",
              active ? "text-foreground" : "text-muted-foreground/40",
            )}
          />
        </span>
        {/*
          The real attribute name, always. A heading that reads "Email" and
          nothing else teaches somebody that their directory has a field called
          Email, and the next thing they do is write that in a filter.
        */}
        <span className="font-dn text-[0.68rem] font-normal leading-tight text-muted-foreground">
          {/* A column Alder computes (no attribute has an underscore) says
              so, rather than inventing an attribute name to put in a filter. */}
          {attribute.startsWith("__") ? "counted" : safeText(attribute)}
        </span>
      </button>
    </th>
  );
}

function RowMenu({
  dn,
  readOnly,
  onOpen,
  onEdit,
  onDelete,
  onExport,
  tabIndex,
}: {
  dn: string;
  tabIndex: number;
  readOnly?: boolean;
  onOpen: (dn: string) => void;
  onEdit?: (dn: string) => void;
  onDelete?: (dn: string) => void;
  onExport?: (dn: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${dn}`} tabIndex={tabIndex}>
          <MoreVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => onOpen(dn)}>
          <Eye />
          Open the entry
        </DropdownMenuItem>
        {onEdit && !readOnly ? (
          <DropdownMenuItem onSelect={() => onEdit(dn)}>
            <Pencil />
            Edit
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(dn)}>
          <Copy />
          Copy the DN
        </DropdownMenuItem>
        {onExport ? (
          <DropdownMenuItem onSelect={() => onExport(dn)}>
            <FileDown />
            Export as LDIF
          </DropdownMenuItem>
        ) : null}
        {onDelete && !readOnly ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={() => onDelete(dn)}>
              <Trash2 />
              Delete…
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A cell shows the first value and says how many more there are.
 *
 * Joining them all reads well for two and wraps a row to six lines for a group
 * with two hundred members. The count is the honest summary, and the entry
 * panel holds the rest.
 */
function cellText(entry: SearchResultEntry, attribute: string): React.ReactNode {
  const attr = attributeOf(entry, attribute);
  if (!attr) return <span className="text-muted-foreground/50">—</span>;
  if (attr.withheld) {
    return (
      <Badge variant="outline" className="font-normal">
        withheld
      </Badge>
    );
  }
  const first = attr.values[0];
  if (first === undefined) return <span className="text-muted-foreground/50">—</span>;
  const extra = attr.values.length - 1;
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="truncate">{safeText(displayText(first))}</span>
      {extra > 0 ? (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          +{extra}
        </span>
      ) : null}
    </span>
  );
}

function cellTitle(entry: SearchResultEntry, attribute: string): string | undefined {
  const attr = attributeOf(entry, attribute);
  if (!attr || attr.withheld) return undefined;
  return safeText(attr.values.map(displayText).join("\n")) || undefined;
}

/** Attribute names are case-insensitive, and options are not part of the name. */
function attributeOf(entry: SearchResultEntry, attribute: string) {
  const wanted = attribute.toLowerCase();
  return entry.attributes?.find(
    (a) => (a.name.split(";")[0] ?? a.name).toLowerCase() === wanted,
  );
}

/** Above this many rows only those near the scroll position are rendered. */
const windowFrom = 150;
/** A row's height before one has been measured: a name and a DN line. */
const estimatedRowHeight = 50;
/** Rows rendered beyond each edge of the visible area, so a fast scroll does not show blank space. */
const overscan = 15;

/**
 * Which rows to render for a scroll position: those in view, and a margin
 * either side. A viewport not measured yet (or a test environment with no
 * layout) gets a screenful from the top. Exported for its test.
 */
export function windowRange(
  scrollTop: number,
  viewport: number,
  rowHeight: number,
  count: number,
): { start: number; end: number } {
  const height = viewport > 0 ? viewport : 800;
  const per = Math.max(rowHeight, 1);
  const first = Math.floor(Math.max(scrollTop, 0) / per);
  const start = Math.max(0, Math.min(first, count) - overscan);
  const end = Math.min(count, first + Math.ceil(height / per) + overscan);
  return { start, end: Math.max(start, end) };
}

/**
 * The row a key moves to, or null for a key the table does not handle or a
 * move off either end. Exported for its test.
 */
export function rowStep(key: string, index: number, count: number): number | null {
  if (index < 0 || count === 0) return null;
  switch (key) {
    case "ArrowDown":
      return index + 1 < count ? index + 1 : null;
    case "ArrowUp":
      return index > 0 ? index - 1 : null;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

function sortValue(entry: SearchResultEntry, key: string): string {
  if (key === dnKey) return entry.rdn ?? rdnOf(entry.dn);
  const attr = attributeOf(entry, key);
  const first = attr?.values[0];
  return first ? displayText(first) : "";
}

function sortRows(entries: SearchResultEntry[], sort: Sort): SearchResultEntry[] {
  if (!sort) return entries;
  const factor = sort.dir === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    const av = sortValue(a, sort.key);
    const bv = sortValue(b, sort.key);
    // An entry missing the attribute sorts last in both directions, so
    // reversing the order never fills the top of the table with blanks.
    if (av === "" && bv === "") return 0;
    if (av === "") return 1;
    if (bv === "") return -1;
    // numeric so uidNumber 9 comes before 10, sensitivity so cn sorts the way
    // the directory matches it: case-insensitively.
    return (
      factor * av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" })
    );
  });
}
