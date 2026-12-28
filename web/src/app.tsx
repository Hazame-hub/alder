import { useEffect, useRef, useState, type AnchorHTMLAttributes, type ReactNode, type Ref } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  Database,
  FileUp,
  Camera,
  ChevronDown,
  ClipboardCheck,
  Package,
  FolderTree,
  Gauge,
  Layers,
  ListChecks,
  Loader2,
  Lock,
  LogOut,
  Menu,
  Moon,
  Search as SearchIcon,
  ShieldAlert,
  Sun,
  User,
  Users,
} from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type { ObjectViewId, SessionInfo } from "@/lib/api";
import { cn } from "@/lib/utils";
import { jumpKeyShortcuts, jumpShortcut } from "@/lib/shortcut";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  TooltipProvider,
} from "@/components/ui";
import { EmptyState } from "@/components/empty-state";
import { useMediaQuery, wideScreen } from "@/lib/media";
import { AlderMark } from "@/components/mark";
import { Toaster } from "@/components/toaster";
import { ConnectScreen } from "@/features/connect";
import { Tree } from "@/features/tree";
import { EntryPanel } from "@/features/entry";
import { SchemaBrowser } from "@/features/schema";
import { SearchPanel } from "@/features/search";
import { parseAttributeList, searchLocation, type SavedSearchOrigin } from "@/lib/saved-search";
import { ImportPanel } from "@/features/import";
import { SnapshotsPanel } from "@/features/snapshots";
import { PackagesPanel } from "@/features/packages";
import { PreflightPanel } from "@/features/preflight";
import { JumpPalette } from "@/features/palette";
import { NewFromTemplateHost } from "@/features/template-create";
import { ChangesetView } from "@/features/changeset";
import { ObjectListPanel } from "@/features/objects";
import { ReferenceChip } from "@/features/reference";
import { OverviewPanel } from "@/features/overview";
import { isDirectoryView, viewTitles, type AppSearch, type AppView } from "@/lib/route";
import { toggleTheme, useTheme } from "@/lib/theme";
import { useChangeset } from "@/lib/changeset";
import { setNavigator } from "@/lib/navigate";
import { SourceLink } from "@/components/source-link";
import { safeText } from "@/lib/display";
import { documentTitle } from "@/lib/document-title";
import { resetHealth, useDirectoryHealth } from "@/lib/directory-health";

/**
 * The top bar offers destinations, and the URL says which one you are on.
 *
 * Directory is the only section with pages of its own, and they sit on a second
 * row rather than behind a menu: Users is a destination, and putting it one
 * click deep inside a dropdown would undo the reason for having it.
 */

export function App() {
  const queryClient = useQueryClient();
  const search = useSearch({ strict: false }) as AppSearch;
  const navigate = useNavigate();

  const view: AppView = search.view ?? "overview";
  const selectedDN = search.dn ?? null;
  const openForEdit = search.edit === true;

  /** Change part of the location, leaving the rest of it alone. */
  const go = (next: Partial<AppSearch>) =>
    void navigate({ to: "/", search: { ...search, ...next } });

  // The error note can offer somewhere to look when the directory refuses a
  // change, and it is rendered too deep to hand a callback to. See
  // lib/navigate for why this one thing is a module store.
  setNavigator(go);

  // Whether the jump palette is open. Up here with the other hooks rather
  // than beside the palette it belongs to: the connection screen and the
  // loading spinner both return before that point, and a hook below an early
  // return is a hook count that changes between renders.
  const [jumpOpen, setJumpOpen] = useState(false);

  // The saved search the search page was opened from, for the heading over
  // it. Held here, in memory, and never in the URL: a link anybody can write
  // must not be able to say it is a reviewed file. A refresh forgets it.
  const [savedOrigin, setSavedOrigin] = useState<SavedSearchOrigin | null>(null);

  const session = useQuery({
    queryKey: ["session"],
    queryFn: async () => unwrap(await api.GET("/session")),
    // A session can expire while the tab is open; re-checking on focus is what
    // turns that into the connection screen rather than a wall of 401s.
    refetchOnWindowFocus: true,
    retry: false,
  });

  // The tab's title names the screen and the server (WCAG 2.4.2).
  const connected = session.data?.connected === true;
  const host = connected ? safeText(session.data?.host ?? "") : "";
  const port = connected ? session.data?.port : undefined;
  useEffect(() => {
    if (session.isPending) return;
    document.title = connected
      ? documentTitle(viewTitles[view], { host, port })
      : documentTitle("Connect");
  }, [session.isPending, connected, view, host, port]);

  // A screen chosen from the navigation moves focus to its h1, so a screen
  // reader announces where it has arrived; otherwise focus stays on the link
  // and the new page is silent. Only for the navigation: the first load, an
  // entry opened from a table or the jump palette keep their own focus.
  const headingOnNextView = useRef(false);
  const goToView = (v: AppView) => {
    if (v !== view) headingOnNextView.current = true;
    go({ view: v });
  };
  useEffect(() => {
    if (!headingOnNextView.current) return;
    headingOnNextView.current = false;
    // After the drawer, if one was open, has handed focus back to its button.
    const timer = window.setTimeout(() => {
      document.querySelector<HTMLElement>("#content h1")?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [view]);

  // Browsing with no entry chosen lands on the first naming context, which is
  // where the directory actually starts. Done here rather than in the URL's
  // defaults because it needs the connection to have answered first.
  useEffect(() => {
    if (view !== "browse" || selectedDN || !session.data?.connected) return;
    const first = session.data.capabilities?.namingContexts?.[0];
    if (first) go({ dn: first });
    // go is stable enough for this; re-running on every render would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, selectedDN, session.data]);

  if (session.isPending) {
    return (
      <div className="grid h-full place-items-center text-sm text-muted-foreground">
        <Loader2 className="size-5 animate-spin" />
      </div>
    );
  }

  if (!session.data?.connected) {
    return (
      <ConnectScreen
        onConnected={(info) => {
          queryClient.setQueryData(["session"], info);
          // Connecting lands on the overview: it is the one page that answers
          // "what am I connected to, and what can I do here".
          go({ view: "overview", dn: undefined, edit: undefined });
        }}
      />
    );
  }

  const info = session.data;
  const contexts = info.capabilities?.namingContexts ?? [];

  // Opening an entry always lands on the tree, whichever page asked for it. The
  // entry panel is where an entry is read and edited, and it lives there.
  const openEntry = (dn: string, forEdit = false) =>
    go({ view: "browse", dn, edit: forEdit ? true : undefined });

  return (
    <TooltipProvider delayDuration={300}>
      <Toaster />
      {/* The first thing Tab reaches, and invisible until it does: the header
          is fourteen stops long, and nobody should have to walk it on every
          page. */}
      <a
        href="#content"
        className="sr-only z-[200] rounded-md bg-background px-3 py-2 text-sm font-medium shadow-lg focus:not-sr-only focus:fixed focus:left-3 focus:top-3"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("content")?.focus();
        }}
      >
        Skip to content
      </a>
      <div className="flex h-full flex-col">
        <TopBar
          info={info}
          view={view}
          onView={goToView}
          onJump={() => setJumpOpen(true)}
        />
        {isDirectoryView(view) ? (
          <DirectoryNav view={view} onView={goToView} />
        ) : null}

        <JumpPalette
          open={jumpOpen}
          onOpenChange={setJumpOpen}
          onEntry={openEntry}
          onView={(v) => go({ view: v })}
          context={{ view, dn: selectedDN, readOnly: info.readOnly === true }}
          onSearch={(filter, base) =>
            go({ view: "search", filter, base, scope: "sub", attrs: undefined, cols: undefined })
          }
        />

        {info.readOnly === true ? null : (
          <NewFromTemplateHost
            namingContexts={contexts}
            onCreated={(dn) => openEntry(dn)}
            onReviewChangeset={() => go({ view: "changeset" })}
          />
        )}

        <div id="content" tabIndex={-1} className="flex min-h-0 flex-1 outline-none">
          {view === "overview" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1 overflow-y-auto">
              <OverviewPanel
                info={info}
                onBrowse={(dn) => openEntry(dn)}
                onView={(v) => go({ view: v })}
                onCompareConfig={() => go({ view: "snapshots", capture: "config" })}
              />
            </Screen>
          ) : view === "browse" ? (
            <BrowseLayout
              selectedDN={selectedDN}
              onSelect={(dn) => go({ dn, edit: undefined })}
            >
              {selectedDN ? (
                <EntryPanel
                  dn={selectedDN}
                  readOnly={info.readOnly === true}
                  onNavigate={openEntry}
                  startEditing={openForEdit}
                  onDeleted={(parent) => go({ dn: parent || undefined, edit: undefined })}
                  schemaTargets={(info.capabilities?.schemaWrite?.targets ?? []).map(
                    (t) => t.dn,
                  )}
                  onOpenSchema={() => go({ view: "schema" })}
                  onSearch={(filter, base) =>
                    go({ view: "search", filter, base, scope: "sub" })
                  }
                  onReviewChangeset={() => go({ view: "changeset" })}
                />
              ) : (
                <EmptyState
                  title="No entry open"
                  action={
                    <Button variant="outline" size="sm" onClick={() => setJumpOpen(true)}>
                      <SearchIcon />
                      Jump to an entry
                    </Button>
                  }
                >
                  Pick an entry from the tree, or jump straight to one by name or DN.
                </EmptyState>
              )}
            </BrowseLayout>
          ) : isDirectoryView(view) ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1">
              <ObjectListPanel
                viewId={view as ObjectViewId}
                namingContexts={contexts}
                readOnly={info.readOnly === true}
                // The same URL parameter the search page uses, so a link to a
                // bigger page of users is a link like any other.
                limit={search.limit}
                onLimitChange={(limit) => go({ limit })}
                onOpenEntry={openEntry}
                onReviewChangeset={() => go({ view: "changeset" })}
              />
            </Screen>
          ) : view === "schema" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1">
              <SchemaBrowser initialQuery={search.find} />
            </Screen>
          ) : view === "search" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1">
              <SearchPanel
                base={search.base ?? searchBaseFor(info, selectedDN)}
                scope={search.scope ?? "sub"}
                filter={search.filter ?? "(objectClass=*)"}
                limit={search.limit ?? 100}
                attrs={parseAttributeList(search.attrs)}
                cols={parseAttributeList(search.cols)}
                origin={savedOrigin}
                readOnly={info.readOnly === true}
                onChange={(next) => go(next)}
                onOpenEntry={openEntry}
                onReviewChangeset={() => go({ view: "changeset" })}
              />
            </Screen>
          ) : view === "changeset" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1 overflow-y-auto">
              <ChangesetView onBrowse={openEntry} />
            </Screen>
          ) : view === "snapshots" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1 overflow-y-auto">
              <SnapshotsPanel
                onReviewChangeset={() => go({ view: "changeset" })}
                openWith={search.capture}
              />
            </Screen>
          ) : view === "packages" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1 overflow-y-auto">
              <PackagesPanel onReviewChangeset={() => go({ view: "changeset" })} />
            </Screen>
          ) : view === "preflight" ? (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1 overflow-y-auto">
              <PreflightPanel />
            </Screen>
          ) : (
            <Screen title={viewTitles[view]} className="min-w-0 flex-1 overflow-y-auto">
              <ImportPanel
                onReviewChangeset={() => go({ view: "changeset" })}
                onBrowse={(dn) => openEntry(dn)}
                onOpenSearch={(saved, folder) => {
                  setSavedOrigin({ search: saved, folder });
                  go({ dn: undefined, ...searchLocation(saved) });
                }}
              />
            </Screen>
          )}
        </div>
      </div>
    </TooltipProvider>
  );
}

/**
 * The screen's landmark, with the one h1 a screen reader's heading outline
 * starts from. Hidden, because every screen already shows its own title
 * under it; what was missing was the level, not the words.
 */
function Screen({
  title,
  className,
  children,
}: {
  title: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <main className={className}>
      <h1 tabIndex={-1} className="sr-only">
        {title}
      </h1>
      {children}
    </main>
  );
}

/**
 * searchBaseFor picks the naming context the current selection sits in.
 *
 * Defaulting to the selected entry itself reads well until the selection is a
 * leaf, at which point a subtree search from it can only ever return that one
 * entry. Starting from its suffix is what the user meant by "search"; they can
 * narrow the base from there.
 */
function searchBaseFor(info: SessionInfo, selectedDN: string | null): string {
  const contexts = info.capabilities?.namingContexts ?? [];
  if (selectedDN) {
    const containing = contexts.find((ctx) =>
      selectedDN.toLowerCase().endsWith(ctx.toLowerCase()),
    );
    if (containing) return containing;
  }
  return contexts[0] ?? selectedDN ?? "";
}

/**
 * A destination in the navigation: a real link, so it opens in a new tab on a
 * middle click or Ctrl+click, and marked aria-current when it is where you
 * are. A plain click stays in the page, keeping the rest of the URL as before.
 */
function ViewLink({
  view,
  current,
  onView,
  className,
  children,
  onClick,
  ...rest
}: {
  view: AppView;
  current: boolean;
  onView: (v: AppView) => void;
  className: string;
  children: ReactNode;
  // The rest is for a menu that renders this as its item (Radix asChild),
  // which hands down a role, a tab index, key handlers and a ref.
  ref?: Ref<HTMLAnchorElement>;
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "className" | "children">) {
  return (
    <a
      {...rest}
      href={`?view=${view}`}
      aria-current={current ? "page" : undefined}
      className={className}
      onClick={(e) => {
        onClick?.(e);
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onView(view);
      }}
    >
      {children}
    </a>
  );
}

function DirectoryNav({
  view,
  onView,
}: {
  view: AppView;
  onView: (v: AppView) => void;
}) {
  const pages: [AppView, string, typeof Database][] = [
    ["browse", "Browse", FolderTree],
    ["users", "Users", User],
    ["groups", "Groups", Users],
    ["organizationalUnits", "Organizational units", Database],
  ];
  return (
    <nav
      aria-label="Directory pages"
      className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-3 py-1"
    >
      {pages.map(([id, label, Icon]) => (
        <ViewLink
          key={id}
          view={id}
          current={view === id}
          onView={onView}
          className={cn(
            "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-sm transition-colors",
            view === id
              ? "bg-accent font-medium text-accent-foreground"
              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )}
        >
          <Icon className="size-3.5" />
          {label}
        </ViewLink>
      ))}
    </nav>
  );
}

/**
 * The way in to the jump palette, for somebody who does not know it exists.
 *
 * The palette is the fastest thing in the application and for three releases
 * nothing said so: a UI audit found Ctrl+K by guessing, having first clicked
 * down the tree to reach an entry whose DN was already on the clipboard. A
 * keystroke with no affordance is a feature only its author has.
 *
 * Shaped like the field it opens rather than an icon, because the gesture it
 * teaches is "type what you are looking for" -- an icon teaches nothing and
 * has to be hovered to find out. The key is printed on it so the second visit
 * costs no click at all, which is the point of advertising a shortcut rather
 * than just a button.
 */
export function JumpButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      // Named by its content, not an aria-label: the label said "Jump to…"
      // while the button showed "Jump to… Ctrl K", and a voice-control user
      // saying what they see must hit the name (WCAG 2.5.3). The shortcut is
      // also stated the way assistive technology reads one.
      aria-keyshortcuts={jumpKeyShortcuts()}
      // A size container: what it shows follows the room the header leaves
      // it, not the viewport. With a reference attached the two pills take
      // most of a 1280-pixel header, and a viewport breakpoint drew the key
      // hint over the connection pill; measured against its own width the
      // label and the hint step aside and the icon stays.
      className="@container ml-auto flex min-w-9 flex-1 items-center overflow-hidden rounded-md border border-border bg-background/60 px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground sm:max-w-56"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <SearchIcon className="size-4 shrink-0" />
        {/* The label stays the accessible name when only the icon shows. */}
        <span className="sr-only truncate @[6.5rem]:not-sr-only">Jump to…</span>
        <kbd className="ml-auto hidden shrink-0 whitespace-nowrap rounded border border-border px-1.5 py-0.5 font-sans text-[11px] leading-none text-muted-foreground @[10.5rem]:inline">
          {jumpShortcut()}
        </kbd>
      </span>
    </button>
  );
}

/**
 * Whether the directory is answering, in the one place that claims it is.
 *
 * The header says "Bound as cn=Directory Manager" and it reads that from
 * GET /session, which is an object in Alder's own memory: measured with the
 * harness 389 DS paused, it answered 200 in 1.6ms and reported a healthy bind
 * while every directory call was timing out at thirty seconds. A header that
 * reports health it has not checked is worse than one that reports nothing,
 * because it sends the reader looking for their own mistake.
 *
 * So this watches what the requests are actually doing. It appears only when
 * something has failed upstream, and it offers the cure, which the interface
 * never used to suggest: disconnect and connect again.
 */
function DirectoryHealth({ onReconnect }: { onReconnect: () => void }) {
  const health = useDirectoryHealth();
  if (health.kind === "ok") return null;
  // Still going. Said while it is happening rather than after it has failed:
  // the operation timeout is thirty seconds, so the honest version of this
  // badge has to appear long before the failure does.
  if (health.kind === "waiting") {
    return (
      <Badge
        variant="warning"
        className="gap-1"
        title="A request to the directory has not come back yet. Alder gives one thirty seconds before it gives up."
      >
        <Loader2 className="size-3 animate-spin" />
        waiting for the directory — {health.seconds}s
      </Badge>
    );
  }
  return (
    <div className="flex items-center gap-1.5">
      <Badge variant="destructive" className="gap-1" title={safeText(health.message)}>
        <ShieldAlert className="size-3" />
        {/* Status 0 is a request that never reached Alder: the directory
            may be fine, and blaming it sends the reader to the wrong server. */}
        {health.status === 0 ? "Alder is not answering" : "the directory is not answering"}
      </Badge>
      <Button variant="outline" size="sm" onClick={onReconnect}>
        Reconnect
      </Button>
    </div>
  );
}

function TopBar({
  info,
  view,
  onView,
  onJump,
}: {
  info: SessionInfo;
  view: AppView;
  onView: (v: AppView) => void;
  onJump: () => void;
}) {
  const queryClient = useQueryClient();
  const dark = useTheme() === "dark";

  /**
   * Let go of the session.
   *
   * Three things were wrong with the obvious version, and an audit hit all
   * three at once: five clicks on Disconnect, nothing on screen, and
   * `DELETE /api/v1/session` answering 503 in the network log.
   *
   * It awaited `invalidateQueries()` before saying "disconnected", and that
   * refetches every live query -- against the directory you are trying to
   * stop talking to. With the directory slow, each one takes the full
   * operation timeout, so the screen sat there. Nothing is refetched now;
   * the cache is dropped, because leaving is not a reason to read anything.
   *
   * It called the API outside the query and mutation caches, so the failure
   * handler that 1.29 put in one place never saw it. It goes through a
   * mutation now, keyed, like every other write.
   *
   * And the request itself was queued behind the in-flight gate that exists
   * to protect the directory, though it touches no directory at all. That
   * one is fixed on the server, in internal/api/limit.go.
   */
  const disconnect = useMutation({
    mutationKey: ["disconnect"],
    mutationFn: async () => unwrap(await api.DELETE("/session")),
    onSettled: () => {
      // Whatever the server said. If the delete failed, the credentials are
      // still in Alder's memory and the session may still be open -- but
      // this tab is done with it, and the honest thing on screen is the
      // connection form rather than a directory we have stopped using. The
      // failure itself reaches the console and the header through the
      // mutation cache, which is the point of routing it that way.
      queryClient.setQueryData(["session"], { connected: false });
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
      resetHealth();
    },
  });

  const staged = useChangeset();
  const [drawer, setDrawer] = useState(false);

  const isCurrent = (id: AppView) => (id === "browse" ? isDirectoryView(view) : view === id);
  const toolCurrent = toolTabs.find(([id]) => view === id);
  const changesetBadge =
    staged.length > 0 ? (
      <Badge variant="success" className="ml-0.5 px-1.5 tabular-nums">
        {staged.length}
      </Badge>
    ) : null;

  return (
    <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
      {/* Below lg the destinations are in a drawer: nine of them need about
          940 pixels, and on a phone they pushed every screen sideways. */}
      <Button
        variant="ghost"
        size="icon-sm"
        className="lg:hidden"
        aria-label="Open the menu"
        aria-haspopup="dialog"
        aria-expanded={drawer}
        onClick={() => setDrawer(true)}
      >
        <Menu />
      </Button>
      <div className="flex shrink-0 items-center gap-2">
        <AlderMark className="size-6" />
        <span className="font-semibold tracking-tight">Alder</span>
      </div>

      {/*
        Five destinations as links, and the four migration tools behind one
        menu. Each tool is still a link inside it, marked aria-current when it
        is the page you are on, and the menu button says which one that is.
      */}
      <nav aria-label="Main" className="hidden shrink-0 items-center gap-0.5 lg:flex">
        {mainTabs.map(([id, label, Icon]) => (
          <ViewLink
            key={id}
            view={id}
            current={isCurrent(id)}
            onView={onView}
            className={tabClass(isCurrent(id))}
          >
            <Icon className="hidden size-4 2xl:block" />
            {label}
            {id === "changeset" ? changesetBadge : null}
          </ViewLink>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger className={cn(tabClass(toolCurrent !== undefined), "outline-none focus-visible:ring-2 focus-visible:ring-ring")}>
            {toolCurrent ? toolCurrent[1] : "Tools"}
            <ChevronDown className="size-3.5 opacity-60" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {toolTabs.map(([id, label, Icon]) => (
              <DropdownMenuItem key={id} asChild>
                <ViewLink view={id} current={view === id} onView={onView} className={cn(view === id && "font-medium")}>
                  <Icon />
                  {label}
                </ViewLink>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>

      <JumpButton onClick={onJump} />

      <div className="flex min-w-0 items-center gap-1.5">
        <DirectoryHealth onReconnect={() => disconnect.mutate()} />
        <ConnectionPill info={info} className="hidden md:flex" />
        <ConnectionPill info={info} compact className="md:hidden" />
        <div className="hidden xl:block">
          <ReferenceChip session={info} />
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          className="hidden sm:inline-flex"
          onClick={toggleTheme}
          aria-label={dark ? "Switch to light" : "Switch to dark"}
        >
          {dark ? <Sun /> : <Moon />}
        </Button>
        <div className="hidden sm:block">
          <SourceLink />
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="hidden md:inline-flex"
          aria-label="Disconnect"
          title="Disconnect"
          onClick={() => disconnect.mutate()}
        >
          <LogOut />
          <span className="hidden 2xl:inline">Disconnect</span>
        </Button>
      </div>

      <Dialog open={drawer} onOpenChange={setDrawer}>
        <DialogContent className={drawerClass}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlderMark className="size-5" />
              Alder
            </DialogTitle>
            <DialogDescription className="sr-only">
              Destinations, and the connection this tab is using.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <nav aria-label="Main" className="flex flex-col gap-0.5">
              {[...mainTabs, ...toolTabs].map(([id, label, Icon]) => (
                <ViewLink
                  key={id}
                  view={id}
                  current={isCurrent(id)}
                  onView={(v) => {
                    setDrawer(false);
                    onView(v);
                  }}
                  className={cn(tabClass(isCurrent(id)), "py-2")}
                >
                  <Icon className="size-4" />
                  {label}
                  {id === "changeset" ? changesetBadge : null}
                </ViewLink>
              ))}
            </nav>
            <div className="space-y-3 border-t border-border pt-4">
              <ConnectionPill info={info} className="w-full max-w-none" />
              <ReferenceChip session={info} />
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={toggleTheme}>
                  {dark ? <Sun /> : <Moon />}
                  {dark ? "Light theme" : "Dark theme"}
                </Button>
                <SourceLink />
              </div>
              <Button variant="outline" size="sm" onClick={() => disconnect.mutate()}>
                <LogOut />
                Disconnect
              </Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </header>
  );
}

const mainTabs: [AppView, string, typeof Database][] = [
  ["overview", "Overview", Gauge],
  ["browse", "Directory", Database],
  ["search", "Search", SearchIcon],
  ["schema", "Schema", Layers],
  ["changeset", "Changeset", ListChecks],
];

/** The migration tools, which share one menu in the header. */
const toolTabs: [AppView, string, typeof Database][] = [
  ["import", "Import", FileUp],
  ["snapshots", "Snapshots & drift", Camera],
  ["packages", "Packages", Package],
  ["preflight", "Preflight", ClipboardCheck],
];

function tabClass(current: boolean): string {
  return cn(
    "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-sm transition-colors",
    current
      ? "bg-accent font-medium text-accent-foreground"
      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
  );
}

/** A dialog drawn as a panel down the left edge, for the menu and the tree. */
const drawerClass =
  "left-0 top-0 h-dvh max-h-none w-80 max-w-[88vw] translate-x-0 translate-y-0 rounded-none border-y-0 border-l-0";

/**
 * Which server, as whom, and how safely, in one place.
 *
 * These were four things in the header: a badge for the transport, a badge
 * for read-only, and two lines of small grey text for the host and the bind
 * DN that wrapped under the tabs. Together they answer one question -- what
 * is this tab connected to -- so they are one pill, coloured by the part that
 * can hurt you. Plaintext has no certificate to verify, so it says
 * "unencrypted" rather than "unverified TLS", which read like a self-signed
 * certificate and understated the risk.
 */
export function ConnectionPill({
  info,
  className,
  compact = false,
}: {
  info: SessionInfo;
  className?: string;
  /** Only the lock and the transport, for a phone's header. The drawer has the rest. */
  compact?: boolean;
}) {
  const unsafe = info.tls === "plaintext" || info.verified === false;
  const transport =
    info.tls === "plaintext"
      ? "unencrypted"
      : info.verified === false
        ? "unverified TLS"
        : info.tls === "starttls"
          ? "StartTLS"
          : "TLS";
  const who = info.bindDn ? safeText(info.bindDn) : "anonymous";
  const server = `${safeText(info.host ?? "")}:${info.port ?? ""}`;
  const Icon = unsafe ? ShieldAlert : Lock;
  return (
    <div
      className={cn(
        "flex min-w-0 max-w-[16rem] shrink items-center gap-1.5 rounded-full 2xl:max-w-[24rem] border px-2.5 py-1 text-xs",
        unsafe ? "border-destructive/50 bg-destructive/10" : "border-border bg-muted/40",
        className,
      )}
      title={`${server} · bound as ${who}${info.vendorName ? ` · ${info.vendorName}` : ""} · ${transport}${info.readOnly ? " · read-only" : ""}`}
      data-testid="connection-pill"
    >
      <Icon className={cn("size-3.5 shrink-0", unsafe ? "text-destructive" : "text-success")} />
      {compact ? null : (
        <>
          <span className="shrink-0 font-dn">{server}</span>
          <span className="min-w-0 truncate font-dn text-muted-foreground">{who}</span>
        </>
      )}
      <span
        className={cn(
          "shrink-0 rounded-full px-1.5 font-medium",
          unsafe ? "bg-destructive text-destructive-foreground" : "bg-success/15 text-success-tint-foreground",
        )}
      >
        {transport}
      </span>
      {info.readOnly && !compact ? (
        <span className="shrink-0 rounded-full border border-border px-1.5">read-only</span>
      ) : null}
    </div>
  );
}

/**
 * The tree and the open entry: side by side where there is room, and below
 * lg the tree becomes a drawer opened from a bar over the entry. On a phone
 * the fixed 288 pixel column left the attribute table so little room that
 * "organizationalPerson" wrapped one letter to a line.
 */
function BrowseLayout({
  selectedDN,
  onSelect,
  children,
}: {
  selectedDN: string | null;
  onSelect: (dn: string) => void;
  children: ReactNode;
}) {
  const wide = useMediaQuery(wideScreen);
  const [open, setOpen] = useState(false);

  if (wide) {
    return (
      <>
        <aside className="flex w-64 shrink-0 flex-col border-r border-border xl:w-72">
          <div className="border-b border-border px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Directory
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-1">
            <Tree selectedDN={selectedDN} onSelect={onSelect} />
          </div>
        </aside>
        <main className="min-w-0 flex-1">
          <h1 tabIndex={-1} className="sr-only">
            Directory
          </h1>
          {children}
        </main>
      </>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <h1 tabIndex={-1} className="sr-only">
            Directory
          </h1>
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <Button variant="outline" size="sm" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
          <FolderTree />
          Tree
        </Button>
        {selectedDN ? (
          <span className="min-w-0 truncate font-dn text-xs text-muted-foreground">{safeText(selectedDN)}</span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">{children}</div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className={drawerClass}>
          <DialogHeader>
            <DialogTitle>Directory</DialogTitle>
            <DialogDescription>Pick an entry to open it.</DialogDescription>
          </DialogHeader>
          <DialogBody className="px-1 py-2">
            <Tree
              selectedDN={selectedDN}
              onSelect={(dn) => {
                setOpen(false);
                onSelect(dn);
              }}
            />
          </DialogBody>
        </DialogContent>
      </Dialog>
    </main>
  );
}
