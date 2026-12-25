import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ChevronRight,
  Folder,
  Globe,
  Loader2,
  Server,
  User,
  Users,
  FileText,
} from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type { TreeNode } from "@/lib/api";
import { ancestorsOf } from "@/lib/values";
import { cn } from "@/lib/utils";
import { safeText } from "@/lib/display";
import { jumpShortcut } from "@/lib/shortcut";

/**
 * How many children one request lists. A container holding more is read a
 * page at a time, on request, so opening ou=people with 100,000 users costs
 * one page and not the directory's afternoon.
 */
export const CHILD_PAGE = 500;

/**
 * Tree is the lazy-loading DIT browser.
 *
 * One level is fetched per expanded node, never a subtree. A directory can hold
 * a million entries under one OU and a browser that fetches eagerly to draw a
 * sidebar is a browser that takes the directory down.
 */
export function Tree({
  selectedDN,
  onSelect,
}: {
  selectedDN: string | null;
  onSelect: (dn: string) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // The item that holds the tree's one tab stop. Null hands it to the
  // selection, which is where somebody tabbing in expects to land.
  const [focusDN, setFocusDN] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  // Selecting an entry from search or a link should reveal it in the tree, so
  // every ancestor of the selection is expanded automatically.
  useEffect(() => {
    if (!selectedDN) return;
    setExpanded((prev) => revealing(prev, selectedDN));
    setFocusDN(null);
  }, [selectedDN]);

  const roots = useQuery({
    queryKey: ["tree", null],
    queryFn: async () => unwrap(await api.GET("/tree", { params: { query: {} } })),
  });

  // A directory with one naming context opens on it: a tree that is a single
  // closed row asks for a click that has only one possible answer.
  const soleRoot = roots.data?.nodes.length === 1 ? roots.data.nodes[0] : undefined;
  useEffect(() => {
    if (!soleRoot?.hasChildren) return;
    setExpanded((prev) => (prev.has(soleRoot.dn) ? prev : new Set(prev).add(soleRoot.dn)));
  }, [soleRoot]);

  const toggle = (dn: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dn)) next.delete(dn);
      else next.add(dn);
      return next;
    });

  // The one tab stop has to exist, or Tab walks straight past the tree. The
  // item that should hold it can be missing for a moment -- the selection's
  // parent still loading, or the selection outside every naming context --
  // and then the first item takes it until a render decides otherwise.
  //
  // That stand-in is set on the DOM behind React's back, so it is marked and
  // handed back as soon as a rendered item holds the stop again. Left there,
  // the tree had two tab stops: the first root kept the one it was lent while
  // the selection's parent loaded. A nested item renders without the tree
  // rendering, so this watches the DOM rather than running after a render.
  const ready = roots.isSuccess;
  useEffect(() => {
    const tree = treeRef.current;
    if (!ready || !tree) return;
    const settle = () => {
      let standIn = tree.querySelector<HTMLElement>("[data-stand-in-stop]");
      if (standIn && standIn.getAttribute("tabindex") !== "0") {
        // React took the stop away from it since, so it is no longer lent.
        standIn.removeAttribute("data-stand-in-stop");
        standIn = null;
      }
      if (tree.querySelector('[role="treeitem"][tabindex="0"]:not([data-stand-in-stop])')) {
        if (standIn) {
          standIn.setAttribute("tabindex", "-1");
          standIn.removeAttribute("data-stand-in-stop");
        }
        return;
      }
      if (standIn) return;
      const first = tree.querySelector<HTMLElement>('[role="treeitem"]');
      first?.setAttribute("tabindex", "0");
      first?.setAttribute("data-stand-in-stop", "");
    };
    settle();
    // settle is idempotent, so its own attribute changes end in a pass that
    // changes nothing.
    const watcher = new MutationObserver(settle);
    watcher.observe(tree, { subtree: true, childList: true, attributeFilter: ["tabindex"] });
    return () => watcher.disconnect();
  }, [ready]);

  if (roots.isPending) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Reading the naming contexts…
      </div>
    );
  }
  if (roots.isError) {
    return (
      <p role="alert" className="p-4 text-sm text-destructive">
        The tree could not be loaded. {(roots.error as Error).message}
      </p>
    );
  }

  const tabStop = focusDN ?? selectedDN ?? roots.data.nodes[0]?.dn ?? null;

  /**
   * The WAI-ARIA tree pattern, read off the DOM.
   *
   * The rendered items are exactly the visible ones -- a collapsed node
   * renders no children -- and document order is display order, so the
   * list the keys move through is a query rather than a second copy of the
   * tree's state that could disagree with what is on screen.
   */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.getAttribute("role") !== "treeitem" || e.altKey || e.ctrlKey || e.metaKey) return;
    const items = Array.from(
      treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
    );
    const index = items.indexOf(target);
    if (index < 0) return;
    const move = treeKeyMove(e.key, index, items.map(describeItem));
    if (!move) return;
    e.preventDefault();
    e.stopPropagation();
    const item = items[move.index];
    if (!item) return;
    if (move.kind === "focus") {
      item.focus();
      return;
    }
    // The "show more" row is an item too, so the keys reach it, but what it
    // opens is the next page rather than an entry.
    if (item.dataset.more !== undefined) {
      item.click();
      return;
    }
    const dn = item.dataset.dn;
    if (!dn) return;
    if (move.kind === "toggle") toggle(dn);
    else onSelect(dn);
  };

  return (
    <div
      ref={treeRef}
      role="tree"
      aria-label="Directory tree"
      className="py-1"
      onKeyDown={onKeyDown}
    >
      {roots.data.nodes.map((node, i) => (
        <TreeItem
          key={node.dn}
          node={node}
          level={1}
          position={i + 1}
          setSize={roots.data.nodes.length}
          expanded={expanded}
          onToggle={toggle}
          selectedDN={selectedDN}
          onSelect={onSelect}
          tabStop={tabStop}
          onFocusItem={setFocusDN}
        />
      ))}
    </div>
  );
}

function describeItem(el: HTMLElement): TreeKeyItem {
  const expanded = el.getAttribute("aria-expanded");
  return {
    level: Number(el.getAttribute("aria-level")) || 1,
    expanded: expanded === null ? undefined : expanded === "true",
    // Type-ahead finds entries by name; the "show more" row has none.
    label: el.dataset.more !== undefined ? "" : (el.dataset.label ?? ""),
  };
}

/** What a key-press needs to know about one visible tree item. */
export type TreeKeyItem = {
  level: number;
  /** Undefined for a leaf, which has nothing to expand. */
  expanded?: boolean;
  label: string;
};

export type TreeMove =
  | { kind: "focus"; index: number }
  | { kind: "toggle"; index: number }
  | { kind: "open"; index: number };

/**
 * What a key does on the visible item at `index`, as the WAI-ARIA tree
 * pattern defines it: Up and Down move, Home and End jump, Right opens a
 * node and then steps into it, Left closes it and then steps out to the
 * parent, Enter and Space open the entry, and a letter moves to the next
 * item whose name starts with it. Null for every other key, so the browser
 * keeps them.
 *
 * Pure, over a flat list in display order, so the test can drive it without
 * a DOM.
 */
export function treeKeyMove(key: string, index: number, items: TreeKeyItem[]): TreeMove | null {
  const here = items[index];
  if (!here) return null;
  switch (key) {
    case "ArrowDown":
      return index + 1 < items.length ? { kind: "focus", index: index + 1 } : null;
    case "ArrowUp":
      return index > 0 ? { kind: "focus", index: index - 1 } : null;
    case "Home":
      return { kind: "focus", index: 0 };
    case "End":
      return { kind: "focus", index: items.length - 1 };
    case "ArrowRight":
      if (here.expanded === false) return { kind: "toggle", index };
      if (here.expanded === true && items[index + 1]?.level === here.level + 1) {
        return { kind: "focus", index: index + 1 };
      }
      return null;
    case "ArrowLeft": {
      if (here.expanded === true) return { kind: "toggle", index };
      for (let i = index - 1; i >= 0; i--) {
        if ((items[i]?.level ?? 0) < here.level) return { kind: "focus", index: i };
      }
      return null;
    }
    case "Enter":
    case " ":
      return { kind: "open", index };
  }
  // Type-ahead: one printable character, searched forward from the next
  // item and wrapping, the way a file manager does it.
  if (key.length === 1 && key.trim() !== "") {
    const wanted = key.toLowerCase();
    for (let step = 1; step <= items.length; step++) {
      const i = (index + step) % items.length;
      if (items[i]?.label.toLowerCase().startsWith(wanted)) return { kind: "focus", index: i };
    }
  }
  return null;
}

function TreeItem({
  node,
  level,
  position,
  setSize,
  expanded,
  onToggle,
  selectedDN,
  onSelect,
  tabStop,
  onFocusItem,
}: {
  node: TreeNode;
  level: number;
  position: number;
  setSize: number;
  expanded: Set<string>;
  onToggle: (dn: string) => void;
  selectedDN: string | null;
  onSelect: (dn: string) => void;
  tabStop: string | null;
  onFocusItem: (dn: string) => void;
}) {
  const isOpen = expanded.has(node.dn);
  const isSelected = selectedDN === node.dn;
  const labelId = useId();
  const depth = level - 1;

  // One page per request, the next only when asked for. A refetch (after an
  // apply) re-reads the pages already shown and no more.
  const children = useInfiniteQuery({
    queryKey: ["tree", node.dn],
    enabled: isOpen && node.hasChildren,
    initialPageParam: "",
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET("/tree", {
          params: {
            query: { dn: node.dn, limit: CHILD_PAGE, ...(pageParam ? { cookie: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (last) => last.cookie || undefined,
  });

  const Icon = useMemo(() => iconFor(node), [node]);
  const pages = children.data?.pages;
  const childNodes = useMemo(() => pages?.flatMap((p) => p.nodes) ?? [], [pages]);
  const lastPage = pages?.[pages.length - 1];
  const moreKey = moreItemKey(node.dn);

  // After "show more", focus goes to the first child it brought, which is
  // where the row was: the row itself moves down, or is gone when that was
  // the last page, and focus left on a removed element falls to the page.
  const groupRef = useRef<HTMLDivElement>(null);
  const focusAfterLoad = useRef<number | null>(null);
  useEffect(() => {
    const at = focusAfterLoad.current;
    if (at === null || children.isFetchingNextPage) return;
    focusAfterLoad.current = null;
    const items = groupRef.current?.querySelectorAll<HTMLElement>(':scope > [role="treeitem"]');
    items?.[Math.min(at, items.length - 1)]?.focus();
  }, [childNodes.length, children.isFetchingNextPage]);

  const showMore = () => {
    if (children.isFetchingNextPage) return;
    focusAfterLoad.current = childNodes.length;
    void children.fetchNextPage();
  };

  return (
    // The item wraps its own group, as the pattern asks, so it is named by
    // its label alone: computed from content, its name would be every
    // descendant's RDN run together.
    <div
      role="treeitem"
      aria-labelledby={labelId}
      aria-level={level}
      aria-posinset={position}
      aria-setsize={setSize}
      aria-expanded={node.hasChildren ? isOpen : undefined}
      aria-selected={isSelected}
      tabIndex={tabStop === node.dn ? 0 : -1}
      data-dn={node.dn}
      data-label={node.rdn.replace(/^[^=]*=/, "")}
      className={treeItemClass}
      onFocus={(e) => {
        if (e.target === e.currentTarget) onFocusItem(node.dn);
      }}
      onClick={(e) => {
        // Items nest, so a click on a child would open every ancestor too.
        e.stopPropagation();
        // On a touch screen a second tap on the open entry expands or folds
        // it: the chevron is the only other way to drill down, and a finger
        // is wider than it.
        if (isSelected && node.hasChildren && coarsePointer()) onToggle(node.dn);
        else onSelect(node.dn);
      }}
    >
      <div
        className={cn(
          "flex cursor-pointer items-center gap-1 rounded-md py-1 pr-2 text-sm transition-colors pointer-coarse:py-0",
          "tree-row",
          isSelected
            ? "bg-primary/12 text-foreground"
            : "hover:bg-accent/70 text-foreground/90",
        )}
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
      >
        {/* For the pointer only. The keyboard has Right and Left, and a button
            here would be a second tab stop on every row. On a touch screen it
            is a 36-pixel target (WCAG 2.5.8 asks for 24), not the 16-pixel
            chevron a mouse needs. */}
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded pointer-coarse:size-9",
            node.hasChildren ? "hover:bg-accent" : "invisible",
          )}
          onClick={(e) => {
            e.stopPropagation();
            onToggle(node.dn);
          }}
        >
          {children.isFetching && isOpen ? (
            <Loader2 className="size-3 animate-spin text-muted-foreground" />
          ) : (
            <ChevronRight
              className={cn(
                "size-3.5 text-muted-foreground transition-transform",
                isOpen && "rotate-90",
              )}
            />
          )}
        </span>
        <Icon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            isSelected ? "text-primary" : "text-muted-foreground",
          )}
        />
        <span id={labelId} className="truncate font-dn" title={safeText(node.dn)}>
          {safeText(node.rdn)}
        </span>
      </div>

      {isOpen ? (
        <div role="group" ref={groupRef}>
          {childNodes.map((child, i) => (
            <TreeItem
              key={child.dn}
              node={child}
              level={level + 1}
              position={i + 1}
              // -1 is ARIA for "not known yet", which is the truth while
              // there are pages still to read.
              setSize={children.hasNextPage ? -1 : childNodes.length}
              expanded={expanded}
              onToggle={onToggle}
              selectedDN={selectedDN}
              onSelect={onSelect}
              tabStop={tabStop}
              onFocusItem={onFocusItem}
            />
          ))}
          {children.hasNextPage ? (
            <MoreChildrenRow
              level={level + 1}
              shown={childNodes.length}
              loading={children.isFetchingNextPage}
              tabStop={tabStop === moreKey}
              onFocus={() => onFocusItem(moreKey)}
              onShowMore={showMore}
            />
          ) : lastPage?.truncated ? (
            // Truncated with no cookie: the server cannot page, so the rest
            // are reachable only by searching for them.
            <p
              className="py-1 text-xs italic text-muted-foreground"
              style={{ paddingLeft: `${(depth + 1) * 12 + 26}px` }}
            >
              More children than this server can list here. Press {jumpShortcut()} to find one
              by name.
            </p>
          ) : null}
          {/* The one place in Alder where a hidden entry can be counted rather
              than merely suspected. Where a server publishes numSubordinates it
              computes the number itself and the access rules do not filter it,
              so this gap is what the bind may not see -- or, on 389 DS, an
              ldapSubEntry such as the replication keep-alive entry, which is
              counted but left out of ordinary searches. Everywhere else,
              a directory you cannot fully read just looks like a smaller one. */}
          {lastPage?.hiddenChildren ? (
            <p
              className="py-1 text-xs italic text-muted-foreground"
              style={{ paddingLeft: `${(depth + 1) * 12 + 26}px` }}
            >
              {lastPage.hiddenChildren}{" "}
              {lastPage.hiddenChildren === 1 ? "child is" : "children are"} counted here but
              not listed: hidden from this bind by access rules, or a server sub-entry
              (such as 389 DS&apos;s replication keep-alive entry) that ordinary searches leave out
            </p>
          ) : null}
          {children.isError ? (
            <p
              role="alert"
              className="py-1 text-xs text-destructive"
              style={{ paddingLeft: `${(depth + 1) * 12 + 26}px` }}
            >
              {(children.error as Error).message}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A tree item's own classes. The focus ring is drawn on the item's row, its
 * first child, and only that: the item also wraps every child below it, and
 * a ring keyed to "inside a focused item" drew one round every descendant.
 */
const treeItemClass =
  "outline-none [&:focus-visible>.tree-row]:outline-2 [&:focus-visible>.tree-row]:outline-offset-[-2px] [&:focus-visible>.tree-row]:outline-ring";

/** The roving-tabindex key of a node's "show more" row. No DN starts with a space. */
function moreItemKey(parentDN: string): string {
  return ` more:${parentDN}`;
}

/** What the "show more" row says, given how many children are on screen. */
export function moreChildrenText(shown: number): { label: string; detail: string } {
  return {
    // No count: the server says there is more, not how much more.
    label: "Show more children…",
    detail: `${shown.toLocaleString("en")} shown`,
  };
}

/**
 * The row after the last child listed, while the server has more.
 *
 * A tree item, so the arrow keys reach it and Enter or Space reads the next
 * page, which takes the place of the old "more children than were listed"
 * that told you there was more and offered no way to it. Paging is the
 * fallback, not the answer, for a container of thousands: the row says how to
 * find one by name, which is usually what somebody scrolling that far wants.
 */
export function MoreChildrenRow({
  level,
  shown,
  loading,
  tabStop,
  onFocus,
  onShowMore,
}: {
  level: number;
  shown: number;
  loading: boolean;
  tabStop: boolean;
  onFocus: () => void;
  onShowMore: () => void;
}) {
  const labelId = useId();
  const detailId = useId();
  const hintId = useId();
  const text = moreChildrenText(shown);
  return (
    <div
      role="treeitem"
      aria-labelledby={`${labelId} ${detailId}`}
      aria-describedby={hintId}
      aria-level={level}
      aria-setsize={-1}
      aria-busy={loading || undefined}
      aria-selected={false}
      tabIndex={tabStop ? 0 : -1}
      data-more=""
      className={treeItemClass}
      onFocus={(e) => {
        if (e.target === e.currentTarget) onFocus();
      }}
      onClick={(e) => {
        e.stopPropagation();
        onShowMore();
      }}
    >
      <div
        className={cn(
          "flex cursor-pointer flex-col rounded-md py-1 pr-2 text-xs transition-colors hover:bg-accent/70",
          "tree-row",
        )}
        style={{ paddingLeft: `${(level - 1) * 12 + 26}px` }}
      >
        <span>
          {loading ? (
            <Loader2 aria-hidden="true" className="mr-1 inline size-3 animate-spin align-[-2px] text-muted-foreground" />
          ) : null}
          <span id={labelId} className="font-medium text-primary">
            {loading ? "Loading more…" : text.label}
          </span>{" "}
          <span id={detailId} className="text-muted-foreground">
            · {text.detail}
          </span>
        </span>
        <span id={hintId} className="text-muted-foreground">
          Looking for one? Press {jumpShortcut()} to find it by name.
        </span>
      </div>
    </div>
  );
}

/**
 * The expanded set with every ancestor of `dn` added.
 *
 * Returns the set it was given when there is nothing to add. That matters:
 * a new Set is a new value, so returning one unconditionally re-rendered
 * the whole tree whenever an already-revealed entry was selected -- to
 * arrive at the state it was already in. Exported for its test, which is
 * the only way to assert an identity that no rendered output shows.
 */
export function revealing(prev: Set<string>, dn: string): Set<string> {
  const next = new Set(prev);
  // The last element of ancestorsOf is the DN itself, and selecting an
  // entry does not expand it.
  for (const ancestor of ancestorsOf(dn).slice(0, -1)) {
    next.add(ancestor);
  }
  return next.size === prev.size ? prev : next;
}

/**
 * iconFor picks an icon from the structural object class.
 *
 * This is the one place a class name is matched literally, and it is purely
 * decorative: an unrecognised class gets the generic icon and nothing else
 * changes.
 */
function iconFor(node: TreeNode) {
  if (node.isNamingContext) return Globe;
  const structural = (node.structural ?? "").toLowerCase();
  if (structural.includes("organizationalunit") || structural === "container") {
    return Folder;
  }
  if (structural.includes("person") || structural === "account") return User;
  if (structural.includes("group") || structural.includes("role")) return Users;
  if (structural.includes("domain") || structural.includes("organization")) {
    return Server;
  }
  return FileText;
}

/** Whether the primary pointer is a finger, read at the moment of the tap. */
function coarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true;
}
