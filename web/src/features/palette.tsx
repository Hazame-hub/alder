import { useEffect, useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  CornerDownLeft,
  FileSearch,
  FileText,
  Folder,
  Plus,
  Search,
  SunMoon,
  User,
  Users,
} from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { Destination, ResolveResult, SearchResponse, SearchResultEntry } from "@/lib/api";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { safeText } from "@/lib/display";
import { displayText, rdnOf } from "@/lib/values";
import { viewTitles, type AppView } from "@/lib/route";
import { toggleTheme } from "@/lib/theme";
import { requestNewEntry, requestNewFromTemplate } from "@/lib/intent";
import { useTemplates } from "@/features/template-create";
import { cn } from "@/lib/utils";

/**
 * One box that takes a DN, a filter, a name, or a command.
 *
 * The target user lives in a terminal and can already name what they want.
 * Making them click down a tree to reach an entry whose DN is on their
 * clipboard is the papercut this removes.
 *
 * The server does the parsing. `internal/dn` and `internal/filter` are the
 * authorities on what these strings are, and a regex here would drift from
 * them the first time either grew a case — the same argument that keeps the
 * LDIF preview server-side.
 *
 * Nothing here guesses. "cn=platform" is a valid one-component DN *and* almost
 * certainly a request to find something called platform, so both destinations
 * come back and you pick.
 *
 * A name is also looked up as it is typed: the search the server built for it
 * is run under the first naming context, a handful of entries at a time, so
 * "user0001" lists user0001 and Enter opens it, instead of offering a search
 * page that then needs another click. /resolve itself still only parses; the
 * lookup is the ordinary /search, debounced, bounded and cancelled as the
 * text changes.
 */

/** How many entries a lookup lists. A palette is for jumping, not browsing. */
const HIT_LIMIT = 8;

/** Wait this long after the last keystroke before asking the directory. */
const DEBOUNCE_MS = 200;

/** Shorter names match half the directory, and the search page is one Enter away. */
const MIN_LOOKUP = 2;

export type PaletteContext = {
  view: AppView;
  /** The entry open in the browse view, if any. */
  dn: string | null;
  readOnly: boolean;
  /** The views a usable template offers "New …" for: users, groups. */
  templateViews?: string[];
};

export type Command = {
  id: string;
  label: string;
  /** Other words it answers to. */
  keywords: string;
  /**
   * What typed words are matched against, when that is not the label. "New
   * entry under uid=user0001" answers to "new entry", not to "user": matched on
   * its label, "new user" typed on a person's page opened the wizard to create
   * a child of that person.
   */
  matchText?: string;
  icon: typeof Search;
  run: () => void;
};

type Item =
  | { kind: "destination"; key: string; destination: Destination }
  | { kind: "hit"; key: string; entry: SearchResultEntry }
  | { kind: "command"; key: string; command: Command };

export function JumpPalette({
  open,
  onOpenChange,
  onEntry,
  onSearch,
  onView,
  context,
}: {
  /* The open state is the caller's, because the header has a button that
     opens this and a keystroke nobody can see is not an affordance. The
     shortcut still lives here: it belongs to the thing it opens. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEntry: (dn: string) => void;
  onSearch: (filter: string, base: string) => void;
  onView: (view: AppView) => void;
  context: PaletteContext;
}) {
  const [text, setText] = useState("");
  const [settled, setSettled] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const setOpen = onOpenChange;

  // Ctrl+K / Cmd+K, which is what this gesture means everywhere else.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  // Every keystroke resets the highlight; the directory is only asked once
  // the typing pauses.
  useEffect(() => {
    setActive(0);
    const timer = window.setTimeout(() => setSettled(text.trim()), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [text]);

  const query = useQuery<ResolveResult, ApiFailure>({
    queryKey: ["resolve", settled],
    enabled: open && settled !== "",
    queryFn: async () =>
      unwrap(await api.GET("/resolve", { params: { query: { q: settled } } })),
  });

  const destinations = useMemo(
    () => (query.data?.query === settled ? query.data.destinations : []),
    [query.data, settled],
  );
  // The search the server built for a name. Not for a filter: one being typed
  // is not a request to run it on every keystroke, and Enter does that.
  const lookup = settled.startsWith("(") || settled.length < MIN_LOOKUP
    ? undefined
    : destinations.find((d) => d.kind === "search" && d.filter && d.base);

  const hits = useQuery<SearchResponse, ApiFailure>({
    queryKey: ["palette-hits", lookup?.base, lookup?.filter],
    enabled: open && lookup !== undefined,
    staleTime: 30_000,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.POST("/search", {
          body: {
            baseDn: lookup?.base ?? "",
            scope: "sub",
            filter: lookup?.filter ?? "",
            limit: HIT_LIMIT,
            pageSize: HIT_LIMIT,
            attributes: ["cn", "displayName", "uid", "mail", "ou", "objectClass"],
          },
          signal,
        }),
      ),
  });

  const templates = useTemplates();
  const templateViews = useMemo(
    () => [...new Set((templates.data?.templates ?? []).filter((t) => t.usable).map((t) => t.view))],
    [templates.data],
  );

  const close = () => {
    setOpen(false);
    setText("");
    setSettled("");
  };

  const commands = useMemo(
    () =>
      paletteCommands(
        { ...context, templateViews },
        { onView, onNewEntry: requestNewEntry, onToggleTheme: toggleTheme, onNewFromTemplate: requestNewFromTemplate },
      ),
    [context, onView, templateViews],
  );

  const items: Item[] = useMemo(() => {
    const out: Item[] = [];
    const typed = text.trim();
    // What was typed a moment ago is not what is in the box now; a stale
    // answer listed under fresh text would open the wrong thing on Enter.
    const fresh = typed === settled;
    if (fresh) {
      for (const d of destinations) {
        if (d.kind === "entry") out.push({ kind: "destination", key: `d:${d.dn}`, destination: d });
      }
    }
    for (const c of matchCommands(typed, commands)) out.push({ kind: "command", key: `c:${c.id}`, command: c });
    if (fresh && lookup && hits.data) {
      for (const e of hits.data.entries) {
        // The DN destination above already offers this one.
        if (out.some((i) => i.kind === "destination" && i.destination.dn === e.dn)) continue;
        out.push({ kind: "hit", key: `h:${e.dn}`, entry: e });
      }
    }
    if (fresh) {
      for (const d of destinations) {
        if (d.kind === "search") out.push({ kind: "destination", key: `s:${d.filter}`, destination: d });
      }
    }
    return out;
  }, [text, settled, destinations, commands, lookup, hits.data]);

  const current = Math.min(active, Math.max(items.length - 1, 0));
  const optionId = (i: number) => `${listId}-o${i}`;

  // The highlighted option stays in view as the arrows move it.
  useEffect(() => {
    document.getElementById(optionId(current))?.scrollIntoView({ block: "nearest" });
    // optionId only depends on listId, which never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    close();
    if (item.kind === "command") {
      item.command.run();
      return;
    }
    if (item.kind === "hit") {
      onEntry(item.entry.dn);
      return;
    }
    const d = item.destination;
    if (d.kind === "entry" && d.dn) {
      onEntry(d.dn);
      return;
    }
    if (d.kind === "search" && d.filter) {
      onSearch(d.filter, d.base ?? "");
    }
  };

  const typed = text.trim();
  const waiting =
    typed !== "" && (typed !== settled || query.isFetching || (lookup !== undefined && hits.isFetching));

  const groups = groupItems(items);

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
      <DialogContent className="top-[20%] translate-y-0 gap-0 p-0" aria-describedby={undefined}>
        <DialogTitle className="sr-only">Jump to</DialogTitle>

        <div className="flex items-center gap-2 border-b border-border px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <Input
            autoFocus
            value={text}
            role="combobox"
            aria-label="Jump to an entry, a search or a command"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={items.length > 0 ? optionId(current) : undefined}
            placeholder="A name, a DN, a filter, or a command"
            className="border-0 font-dn shadow-none focus-visible:ring-0"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive(items.length === 0 ? 0 : (current + 1) % items.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive(items.length === 0 ? 0 : (current - 1 + items.length) % items.length);
              } else if (e.key === "Enter") {
                // Enter takes the highlighted row, which starts as the first:
                // the DN when the input is one, else the best match.
                e.preventDefault();
                choose(items[current]);
              }
            }}
          />
        </div>

        <div id={listId} role="listbox" aria-label="Results" className="max-h-80 overflow-y-auto p-1">
          {groups.map(({ heading, entries }) => (
            <GroupOf key={heading} heading={heading}>
              {entries.map(({ item, index }) => (
                <div
                  key={item.key}
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === current}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                    index === current ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                  onMouseMove={() => index !== current && setActive(index)}
                  // Keep the focus in the box, so the arrows still work after a hover.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(item)}
                >
                  <ItemRow item={item} />
                  {index === current ? (
                    <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  ) : null}
                </div>
              ))}
            </GroupOf>
          ))}
        </div>

        <div className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          {typed === "" ? (
            "Type a name to find an entry, paste a DN to open it, type an RFC 4515 filter to run it, or pick a command."
          ) : waiting ? (
            "Looking…"
          ) : hits.isError ? (
            <span role="alert">The lookup failed: {safeText(hits.error.message)}</span>
          ) : items.length === 0 ? (
            "That is not a DN, not a filter yet, and no command is called that."
          ) : (
            "↑ ↓ to move, Enter to open, Esc to close."
          )}
        </div>
        {/* What a screen reader hears when the list changes under the box. */}
        <div className="sr-only" aria-live="polite">
          {typed !== "" && !waiting ? `${items.length} ${items.length === 1 ? "result" : "results"}` : ""}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function GroupOf({ heading, children }: { heading: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="pb-1">
      <div id={id} aria-hidden="true" className="px-2 pb-0.5 pt-1.5 text-[0.68rem] font-medium uppercase tracking-wide text-muted-foreground">
        {heading}
      </div>
      {children}
    </div>
  );
}

function ItemRow({ item }: { item: Item }) {
  if (item.kind === "command") {
    const Icon = item.command.icon;
    return (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{item.command.label}</span>
      </>
    );
  }
  if (item.kind === "hit") {
    const { title, context } = hitLabel(item.entry);
    const Icon = hitIcon(item.entry);
    return (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{safeText(title)}</span>
          {context ? (
            <span className="ml-2 font-dn text-xs text-muted-foreground">{safeText(context)}</span>
          ) : null}
        </span>
      </>
    );
  }
  const d = item.destination;
  return (
    <>
      {d.kind === "entry" ? (
        <FileSearch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      ) : (
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 truncate font-dn">{safeText(d.label)}</span>
    </>
  );
}

/** Items under their headings, each keeping its index in the flat list the keys move through. */
function groupItems(items: Item[]) {
  const out: { heading: string; entries: { item: Item; index: number }[] }[] = [];
  items.forEach((item, index) => {
    const heading =
      item.kind === "hit"
        ? "Entries"
        : item.kind === "command"
          ? "Commands"
          : item.destination.kind === "entry"
            ? "Open"
            : "Search";
    const last = out[out.length - 1];
    if (last && last.heading === heading) last.entries.push({ item, index });
    else out.push({ heading, entries: [{ item, index }] });
  });
  return out;
}

/**
 * The commands the palette offers here: every destination, the theme, and a
 * new entry under the one that is open.
 */
export function paletteCommands(
  context: PaletteContext,
  actions: {
    onView: (v: AppView) => void;
    onNewEntry: () => void;
    onToggleTheme: () => void;
    onNewFromTemplate?: (view: string) => void;
  },
): Command[] {
  const icons: Partial<Record<AppView, typeof Search>> = {
    users: User,
    groups: Users,
    browse: Folder,
  };
  const out: Command[] = [];
  // First, so "new user" and "new group" land on the thing those words mean.
  if (!context.readOnly && actions.onNewFromTemplate) {
    const fromTemplate = actions.onNewFromTemplate;
    for (const [view, label, keywords, icon] of [
      ["users", "New user…", "create add person account", User],
      ["groups", "New group…", "create add team", Users],
    ] as const) {
      if (!context.templateViews?.includes(view)) continue;
      out.push({ id: `new-${view}`, label, keywords, icon, run: () => fromTemplate(view) });
    }
  }
  if (context.view === "browse" && context.dn && !context.readOnly) {
    out.push({
      id: "new-entry",
      label: `New entry under ${rdnOf(context.dn)}`,
      keywords: "create add child",
      matchText: "New entry under",
      icon: Plus,
      run: actions.onNewEntry,
    });
  }
  for (const [view, title] of Object.entries(viewTitles) as [AppView, string][]) {
    if (view === context.view) continue;
    out.push({
      id: `go-${view}`,
      label: `Go to ${title}`,
      keywords: view === "browse" ? "tree browse open" : view,
      icon: icons[view] ?? ArrowRight,
      run: () => actions.onView(view),
    });
  }
  out.push({
    id: "theme",
    label: "Toggle light and dark theme",
    keywords: "dark light mode colour color appearance",
    icon: SunMoon,
    run: actions.onToggleTheme,
  });
  return out;
}

/**
 * The commands that answer to what was typed: every word typed must start a
 * word of the label or its keywords. Empty text lists them all, which is how
 * somebody finds out they exist.
 */
export function matchCommands(text: string, commands: Command[]): Command[] {
  const typed = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (typed.length === 0) return commands;
  // A DN or a filter is never a command, and listing "Go to Groups" under a
  // pasted DN that contains "groups" would only push the DN down.
  if (/[=(]/.test(text)) return [];
  return commands.filter((c) => {
    const words = `${c.matchText ?? c.label} ${c.keywords}`.toLowerCase().split(/[^a-z0-9&]+/).filter(Boolean);
    return typed.every((t) => words.some((w) => w.startsWith(t)));
  });
}

function firstValue(entry: SearchResultEntry, name: string): string | undefined {
  const attr = entry.attributes?.find((a) => (a.name.split(";")[0] ?? a.name).toLowerCase() === name);
  const v = attr?.values[0];
  return v === undefined ? undefined : displayText(v);
}

/**
 * What a hit is called and where it lives. The name a person would say --
 * displayName, then cn, uid, ou -- with the RDN and parent DN as the context
 * that tells two Alices apart.
 */
export function hitLabel(entry: SearchResultEntry): { title: string; context: string } {
  const rdn = entry.rdn ?? rdnOf(entry.dn);
  const title =
    firstValue(entry, "displayname") ??
    firstValue(entry, "cn") ??
    firstValue(entry, "uid") ??
    firstValue(entry, "ou") ??
    rdn;
  const parent = entry.dn.slice(entry.dn.indexOf(",") + 1);
  const named = title === rdn ? "" : `${rdn}, `;
  return { title, context: parent === entry.dn ? named.replace(/, $/, "") : `${named}${parent}` };
}

function hitIcon(entry: SearchResultEntry) {
  const classes = (entry.attributes?.find((a) => a.name.toLowerCase() === "objectclass")?.values ?? [])
    .map((v) => displayText(v).toLowerCase());
  if (classes.some((c) => c.includes("group"))) return Users;
  if (classes.some((c) => c.includes("person") || c === "account")) return User;
  if (classes.some((c) => c.includes("organizationalunit"))) return Folder;
  return FileText;
}
