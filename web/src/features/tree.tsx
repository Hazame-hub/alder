import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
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
  useEffect(() => {
    const tree = treeRef.current;
    if (!tree || tree.querySelector('[role="treeitem"][tabindex="0"]')) return;
    tree.querySelector<HTMLElement>('[role="treeitem"]')?.setAttribute("tabindex", "0");
  });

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
    const dn = item?.dataset.dn;
    if (!item || !dn) return;
    if (move.kind === "focus") item.focus();
    else if (move.kind === "toggle") toggle(dn);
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
    label: el.dataset.label ?? "",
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

  const children = useQuery({
    queryKey: ["tree", node.dn],
    enabled: isOpen && node.hasChildren,
    queryFn: async () =>
      unwrap(await api.GET("/tree", { params: { query: { dn: node.dn, limit: 500 } } })),
  });

  const Icon = useMemo(() => iconFor(node), [node]);
  const childNodes = children.data?.nodes ?? [];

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
      className="group/item outline-none"
      onFocus={(e) => {
        if (e.target === e.currentTarget) onFocusItem(node.dn);
      }}
      onClick={(e) => {
        // Items nest, so a click on a child would open every ancestor too.
        e.stopPropagation();
        onSelect(node.dn);
      }}
    >
      <div
        className={cn(
          "flex cursor-pointer items-center gap-1 rounded-md py-1 pr-2 text-sm transition-colors",
          // The focus ring is drawn on the row rather than the item, which
          // also wraps every child below it.
          "group-focus-visible/item:outline-2 group-focus-visible/item:outline-offset-[-2px] group-focus-visible/item:outline-ring",
          isSelected
            ? "bg-primary/12 text-foreground"
            : "hover:bg-accent/70 text-foreground/90",
        )}
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
      >
        {/* For the mouse only. The keyboard has Right and Left, and a button
            here would be a second tab stop on every row. */}
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded",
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
        <div role="group">
          {childNodes.map((child, i) => (
            <TreeItem
              key={child.dn}
              node={child}
              level={level + 1}
              position={i + 1}
              setSize={childNodes.length}
              expanded={expanded}
              onToggle={onToggle}
              selectedDN={selectedDN}
              onSelect={onSelect}
              tabStop={tabStop}
              onFocusItem={onFocusItem}
            />
          ))}
          {children.data?.truncated ? (
            <p
              className="py-1 text-xs italic text-muted-foreground"
              style={{ paddingLeft: `${(depth + 1) * 12 + 26}px` }}
            >
              more children than were listed
            </p>
          ) : null}
          {/* The one place in Alder where a hidden entry can be counted rather
              than merely suspected. Where a server publishes numSubordinates it
              computes the number itself and the access rules do not filter it,
              so this gap is exactly what the bind may not see. Everywhere else,
              a directory you cannot fully read just looks like a smaller one. */}
          {children.data?.hiddenChildren ? (
            <p
              className="py-1 text-xs italic text-warning-tint-foreground"
              style={{ paddingLeft: `${(depth + 1) * 12 + 26}px` }}
            >
              {children.data.hiddenChildren}{" "}
              {children.data.hiddenChildren === 1 ? "child is" : "children are"}{" "}
              here that this session may not see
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
