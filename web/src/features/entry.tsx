import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import {
  Ban,
  Copy,
  Download,
  FolderSearch,
  KeyRound,
  Layers,
  ListChecks,
  Loader2,
  Lock,
  Pencil,
  Plus,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type {
  AttributeValue,
  ChangeRequest,
  EntryAttribute,
  EntryView,
  SessionInfo,
} from "@/lib/api";
import {
  displayText,
  formatGeneralizedTime,
  parentOf,
  rdnOf,
} from "@/lib/values";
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
import {
  Checkbox,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { CopyEntryDialog, SetPasswordDialog } from "@/features/entry-dialogs";
import { MembershipActions } from "@/features/membership";
import { ReferencedByButton } from "@/features/referenced-by";
import { AccessButton } from "@/features/access";
import { IndexesButton } from "@/features/indexes";
import { EntryUnlockButton, LockAccountButton, PolicyButton } from "@/features/policy";
import { looksLocked } from "@/lib/locked";
import { EntryReplicationButton } from "@/features/replication";
import { ExpandMembersButton } from "@/features/members";
import { CompareButton } from "@/features/compare";
import { DeleteSubtreeButton } from "@/features/delete-subtree";
import { configPlace, inConfigTree } from "@/lib/config-tree";
import { AddAttribute, AttributeEditor, type ConfigMark } from "@/components/attribute-editor";
import { computeMods, snapshot, type Draft } from "@/lib/mods";
import { CreateEntryDialog } from "@/features/create-entry";
import { useNewEntryRequest } from "@/lib/intent";
import { CopyButton, LdifBlock } from "@/components/ldif-block";
import { safeText } from "@/lib/display";
import { cn } from "@/lib/utils";
import { ActionMenu, ActionMenuGroup, ActionTrigger } from "@/components/action-menu";
import { MemberOfSection } from "@/features/member-of";
import { DnPicker } from "@/components/dn-picker";
import { containerFilter, isAtOrBelow, normalDn, planRename } from "@/lib/rename";
import { changeset } from "@/lib/changeset";
import { leavesEntry } from "@/lib/unsaved";
import type { AppSearch } from "@/lib/route";

export function EntryPanel({
  dn,
  onNavigate,
  onDeleted,
  readOnly,
  schemaTargets,
  onOpenSchema,
  onSearch,
  onReviewChangeset,
  startEditing = false,
}: {
  dn: string;
  onNavigate: (dn: string) => void;
  onDeleted: (parentDN: string) => void;
  readOnly: boolean;
  /** The entries this server keeps its schema definitions in. */
  schemaTargets?: string[];
  onOpenSchema?: () => void;
  /** Runs a filter on the search page. Used by the "referenced by" link. */
  onSearch?: (filter: string, base: string) => void;
  /** Opens the changeset, after a subtree has been staged into it. */
  onReviewChangeset?: () => void;
  /**
   * Open straight into the editor, for callers whose action was "edit this"
   * rather than "show me this" — the row menu in a table, mainly.
   */
  startEditing?: boolean;
}) {
  const [editing, setEditing] = useState(startEditing && !readOnly);
  const [showLdif, setShowLdif] = useState(false);
  const holdsSchema = (schemaTargets ?? []).some(
    (t) => t.toLowerCase() === dn.toLowerCase(),
  );

  const entry = useQuery({
    queryKey: ["entry", dn],
    queryFn: async () =>
      unwrap(await api.GET("/entry", { params: { query: { dn } } })),
    // Refetching under an open editor is deliberate. The editor holds its own
    // frozen baseline, so a refetch can no longer disturb what is being typed,
    // and it is the only thing that can notice somebody else changing the entry
    // underneath. Turning it off while editing would make the drift warning
    // below unreachable, which is the opposite of what it is for.
    refetchOnWindowFocus: true,
  });

  // Leaving edit mode when the DN changes prevents an edit begun on one entry
  // from being applied to another. The caller's intent is re-read at the same
  // moment, so "edit that one" opens the editor on arrival, and cancelling out
  // of it afterwards still sticks.
  useEffect(() => setEditing(startEditing && !readOnly), [dn, startEditing, readOnly]);

  // Where the keyboard goes. The control somebody pressed often goes away with
  // what it did -- Edit and Cancel swap places, a table row is replaced by the
  // entry it opened -- and the browser then hands focus to <body>, so the next
  // Tab starts from the top of the page. Edit lands on the first field,
  // Cancel and an entry opened from elsewhere on the heading. A focus that is
  // still somewhere (the tree item that opened this, say) is left alone.
  const heading = useRef<HTMLHeadingElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<"field" | "heading" | null>(null);
  const loaded = entry.data?.dn;
  useEffect(() => {
    if (!loaded) return;
    const want = focusAfter.current;
    focusAfter.current = null;
    if (want === "field") {
      const fields = Array.from(
        panel.current?.querySelectorAll<HTMLElement>(
          "input:not([type=hidden]):not([type=checkbox]):not([disabled]), textarea:not([disabled])",
        ) ?? [],
      );
      // Past objectClass, which leads the form and is seldom what is edited.
      const field = fields.find((f) => !/^objectclass\b/i.test(f.getAttribute("aria-label") ?? "")) ?? fields[0];
      (field ?? heading.current)?.focus();
      return;
    }
    const active = document.activeElement;
    // Not on a page that has just loaded: there the first Tab belongs to the
    // skip link, and nothing was pressed that went away.
    const dropped = (active === null || active === document.body) && hasInteracted();
    if (want === "heading" || dropped) heading.current?.focus();
  }, [loaded, editing]);

  if (entry.isPending) {
    return (
      <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Reading {safeText(dn)}
      </div>
    );
  }
  if (entry.isError) {
    return (
      <div className="p-6">
        <ErrorNote title="This entry could not be read" error={entry.error as ApiFailure} />
      </div>
    );
  }

  const data = entry.data;
  // The editor works on attributes, so it always shows them.
  const ldifShown = showLdif && !editing;

  return (
    <div className="flex h-full flex-col">
      <EntryHeader
        entry={data}
        onSearch={onSearch}
        onReviewChangeset={onReviewChangeset}
        editing={editing}
        readOnly={readOnly}
        headingRef={heading}
        onEdit={() => {
          focusAfter.current = "field";
          setEditing(true);
        }}
        onCancelEdit={() => {
          focusAfter.current = "heading";
          setEditing(false);
        }}
        onNavigate={onNavigate}
        onDeleted={onDeleted}
        showLdif={ldifShown}
        onToggleLdif={() => setShowLdif((v) => !v)}
      />

      <div
        ref={panel}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5"
        id="entry-tabpanel"
        role={editing ? undefined : "tabpanel"}
        aria-labelledby={editing ? undefined : `entry-tab-${ldifShown ? "ldif" : "attributes"}`}
      >
        {ldifShown ? (
          <div className="mb-5">
            <LdifBlock
              text={data.ldif ?? ""}
              filename={`${rdnOf(data.dn).replace(/[^\w.-]/g, "-")}.ldif`}
            />
            {/*
              Not "use Export if you need them", which is what this said.
              That sentence sent an operator to the one control that would
              write the root password to a file, from the screen that had
              just refused to show it -- and an audit followed it straight
              there. Export now carries a digest and never a usable
              credential, and this line no longer recommends the trip.
            */}
            <p className="mt-2 text-xs text-muted-foreground">
              The entry as an LDIF content record. Secrets are omitted: a
              password is a thing this screen can tell you about, not a thing
              it can hand you.
            </p>
          </div>
        ) : null}

        {/*
          Definitions in this entry are held as values of one operational
          attribute — a thousand of them on a server that keeps its whole schema
          here. They can be written, but not one at a time, and not legibly: the
          editor would be a textarea list nobody can review. The schema editor
          does it properly, so this says where to go rather than leaving someone
          to conclude the schema cannot be edited at all.
        */}
        {holdsSchema ? (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted/40 px-3 py-2.5">
            <Layers className="size-4 shrink-0 text-muted-foreground" />
            <p className="min-w-0 flex-1 text-sm text-muted-foreground">
              This entry holds the server's schema. Object classes and attribute
              types are added, changed and removed one at a time in the schema
              browser, which previews each as LDIF like any other change.
            </p>
            {onOpenSchema ? (
              <Button variant="outline" size="sm" onClick={onOpenSchema}>
                Open the schema browser
              </Button>
            ) : null}
          </div>
        ) : null}

        {ldifShown ? null : editing ? (
          // Keyed by DN so that navigating to another entry starts a fresh
          // editor rather than carrying the previous one's baseline across.
          <EntryEditor
            key={data.dn}
            entry={data}
            onDone={() => {
              focusAfter.current = "heading";
              setEditing(false);
            }}
            onNavigate={onNavigate}
          />
        ) : (
          <>
            {/* Groups that name a person, with Add to group: features/member-of. */}
            <MemberOfSection entry={data} readOnly={readOnly} onNavigate={onNavigate} />
            <EntryReader entry={data} onNavigate={onNavigate} />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Whether anybody has pressed a key or a pointer in this page yet. Focus that
 * is on <body> before then is where a fresh page starts, not focus that a
 * vanished control dropped.
 */
let interacted = false;
if (typeof window !== "undefined") {
  const mark = () => {
    interacted = true;
  };
  window.addEventListener("keydown", mark, true);
  window.addEventListener("pointerdown", mark, true);
}
function hasInteracted(): boolean {
  return interacted;
}

/* --- header --------------------------------------------------------------- */

function EntryHeader({
  entry,
  onSearch,
  onReviewChangeset,
  editing,
  readOnly,
  onEdit,
  onCancelEdit,
  onNavigate,
  onDeleted,
  showLdif,
  onToggleLdif,
  headingRef,
}: {
  entry: EntryView;
  headingRef?: React.Ref<HTMLHeadingElement>;
  onSearch?: (filter: string, base: string) => void;
  onReviewChangeset?: () => void;
  editing: boolean;
  readOnly: boolean;
  onEdit: () => void;
  onCancelEdit: () => void;
  onNavigate: (dn: string) => void;
  onDeleted: (parentDN: string) => void;
  showLdif: boolean;
  onToggleLdif: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [deleteChange, setDeleteChange] = useState<ChangeRequest | null>(null);
  // Bumped by the Delete dialog's "Delete with contents…" to open that dialog.
  const [subtreeRequests, setSubtreeRequests] = useState(0);
  const [adding, setAdding] = useState(false);
  // The jump palette's "New entry" command.
  useNewEntryRequest(() => setAdding(true));
  const [copying, setCopying] = useState(false);
  const [settingPassword, setSettingPassword] = useState(false);

  // Only offer a password control where the server can actually perform the
  // operation, rather than offering one that can only fail.
  const queryClient = useQueryClient();
  const session = queryClient.getQueryData<SessionInfo>(["session"]) ?? {
    connected: true,
  };
  const canSetPassword = session.capabilities?.passwordModify === true;
  // The root of the server's own configuration is not an entry to delete or
  // rename: taking it away takes the server's configuration with it, and no
  // dialog makes that a thing to offer next to "Copy".
  const configHere = configPlace(session, entry.dn);

  // The picker searches the naming context this entry sits in. Searching from
  // the entry itself would only ever find the entry.
  const membershipBase = (() => {
    const contexts =
      queryClient.getQueryData<SessionInfo>(["session"])?.capabilities
        ?.namingContexts ?? [];
    return (
      contexts.find((ctx) => entry.dn.toLowerCase().endsWith(ctx.toLowerCase())) ??
      contexts[0] ??
      entry.dn
    );
  })();

  const writable = !readOnly && !editing;
  const contextual = contextualActions(entry, canSetPassword);
  const membershipChanged = () =>
    void queryClient.invalidateQueries({ queryKey: ["entry", entry.dn] });
  const passwordAction = canSetPassword ? (
    <ActionTrigger variant="outline" icon={<KeyRound />} onSelect={() => setSettingPassword(true)}>
      Password
    </ActionTrigger>
  ) : null;
  const childAction = (
    <ActionTrigger variant="outline" icon={<Plus />} onSelect={() => setAdding(true)}>
      Child
    </ActionTrigger>
  );

  return (
    <div className="border-b border-border px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 max-w-full">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="min-w-0 truncate text-base font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
            >
              {safeText(rdnOf(entry.dn))}
            </h2>
            {entry.requirements?.structural ? (
              <Badge variant="secondary">{entry.requirements.structural}</Badge>
            ) : (
              <Badge variant="warning">no single structural class</Badge>
            )}
            {entry.hasChildren ? <Badge variant="outline">has children</Badge> : null}
            {looksLocked(entry.attributes) ? (
              <>
                <Badge variant="destructive" title="The server holds an attribute on this entry that locks the account">
                  account locked
                </Badge>
                {/* The badge announced the problem and offered nothing. */}
                <EntryUnlockButton dn={entry.dn} readOnly={readOnly} />
              </>
            ) : null}
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-1.5">
            <p className="min-w-0 truncate font-dn text-muted-foreground" title={safeText(entry.dn)}>
              {safeText(entry.dn)}
            </p>
            {/* shrink-0: in this row it was squeezed to 22 pixels wide, under
                the 24 by 24 that WCAG 2.5.8 asks of a target. */}
            <CopyButton text={entry.dn} className="shrink-0" />
          </div>
        </div>

        {/*
          A few actions in the bar and the rest in one menu. All of them sat
          in this row once -- nineteen on a group -- and a row that never
          shrank pushed Edit and Delete off a 1440 pixel screen. What stays
          out is what this kind of entry is usually opened for: members on a
          group, a password on an account, a child under a container. The
          lenses that only read, and everything else that writes, are in
          "More", each still owning its dialog (see components/action-menu).
        */}
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {contextual.members ? (
            <ExpandMembersButton dn={entry.dn} onNavigate={onNavigate} />
          ) : null}
          {contextual.referencedBy && entry.referencedByFilter ? (
            <ReferencedByButton
              dn={entry.dn}
              filter={entry.referencedByFilter}
              searchBase={membershipBase}
              readOnly={readOnly}
              onNavigate={onNavigate}
              onSearch={onSearch}
            />
          ) : null}
          {writable && contextual.addMember ? (
            <MembershipActions
              entry={entry}
              readOnly={readOnly}
              pickerBase={membershipBase}
              onChanged={membershipChanged}
              part="primary"
            />
          ) : null}
          {writable && contextual.password ? passwordAction : null}
          {writable && contextual.child ? childAction : null}

          <ActionMenu>
            <ActionMenuGroup label="Look closer">
              {contextual.members ? null : (entry.membershipAttributes ?? []).length > 0 ? (
                <ExpandMembersButton dn={entry.dn} onNavigate={onNavigate} />
              ) : null}
              {contextual.referencedBy || !entry.referencedByFilter ? null : (
                <ReferencedByButton
                  dn={entry.dn}
                  filter={entry.referencedByFilter}
                  searchBase={membershipBase}
                  readOnly={readOnly}
                  onNavigate={onNavigate}
                  onSearch={onSearch}
                />
              )}
              <CompareButton dn={entry.dn} />
              {/* Only ever rendered on a backend: the panel asks the server
                  which entries are backends and returns nothing otherwise. */}
              <IndexesButton dn={entry.dn} readOnly={readOnly} />
              <AccessButton dn={entry.dn} />
              <PolicyButton dn={entry.dn} />
              <EntryReplicationButton dn={entry.dn} />
              <ExportButton dn={entry.dn} />
            </ActionMenuGroup>
            {writable ? (
              <ActionMenuGroup label="Change">
                {contextual.child ? null : childAction}
                <ActionTrigger icon={<Copy />} onSelect={() => setCopying(true)}>
                  Copy
                </ActionTrigger>
                {contextual.password || !contextual.passwordPermitted ? null : passwordAction}
                {/* Beside Password, the other thing done to an account
                    (referencedBy is true exactly on accounts), and only while
                    it is not locked: a locked account has Unlock beside its
                    badge. Offered where no password can be set too --
                    disabling a leaver does not depend on RFC 3062; whether
                    this server would enforce it is the report's to say. */}
                {contextual.referencedBy && !looksLocked(entry.attributes) ? (
                  <LockAccountButton dn={entry.dn} />
                ) : null}
                {configHere === "root" ? null : (
                  <ActionTrigger icon={<Tag />} onSelect={() => setRenaming(true)}>
                    Rename or move
                  </ActionTrigger>
                )}
                <MembershipActions
                  entry={entry}
                  readOnly={readOnly}
                  pickerBase={membershipBase}
                  onChanged={membershipChanged}
                  part={contextual.addMember ? "secondary" : "all"}
                />
                {entry.hasChildren && onReviewChangeset && configHere !== "root" ? (
                  <DeleteSubtreeButton
                    dn={entry.dn}
                    info={session}
                    onReviewChangeset={onReviewChangeset}
                    openRequests={subtreeRequests}
                  />
                ) : null}
              </ActionMenuGroup>
            ) : null}
          </ActionMenu>

          {readOnly ? (
            <Badge variant="outline" className="gap-1">
              <Lock className="size-3" />
              read-only
            </Badge>
          ) : editing ? (
            <Button variant="outline" size="sm" onClick={onCancelEdit}>
              <X />
              Cancel
            </Button>
          ) : (
            <>
              {configHere === "root" ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10"
                  onClick={() => setDeleteChange({ dn: entry.dn, type: "delete" })}
                >
                  <Trash2 />
                  Delete
                </Button>
              )}
              <Button size="sm" onClick={onEdit}>
                <Pencil />
                Edit
              </Button>
            </>
          )}
        </div>
      </div>

      {editing ? null : (
        <div role="tablist" aria-label="How to show this entry" className="-mb-3 mt-3 flex gap-1">
          {(["attributes", "ldif"] as const).map((id) => {
            const selected = (id === "ldif") === showLdif;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`entry-tab-${id}`}
                aria-selected={selected}
                aria-controls="entry-tabpanel"
                tabIndex={selected ? 0 : -1}
                onClick={() => selected || onToggleLdif()}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    onToggleLdif();
                    const other = id === "ldif" ? "attributes" : "ldif";
                    document.getElementById(`entry-tab-${other}`)?.focus();
                  }
                }}
                className={cn(
                  "-mb-px border-b-2 px-3 py-1.5 text-sm transition-colors",
                  selected
                    ? "border-primary font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {id === "ldif" ? "LDIF" : "Attributes"}
              </button>
            );
          })}
        </div>
      )}

      {entry.requirements?.unknown?.length ? (
        <p className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-tint-foreground">
          The schema does not define these object classes on this entry:{" "}
          <span className="font-mono">{entry.requirements.unknown.join(", ")}</span>.
          Their attributes cannot be checked.
        </p>
      ) : null}

      <RenameDialog
        entry={entry}
        open={renaming}
        onOpenChange={setRenaming}
        onRenamed={onNavigate}
        searchBase={membershipBase}
      />
      <CreateEntryDialog
        parentDN={entry.dn}
        open={adding}
        onOpenChange={setAdding}
        onCreated={onNavigate}
      />
      <CopyEntryDialog
        entry={entry}
        open={copying}
        onOpenChange={setCopying}
        onCreated={onNavigate}
      />
      <SetPasswordDialog
        dn={entry.dn}
        open={settingPassword}
        onOpenChange={setSettingPassword}
      />
      <ChangeDialog
        change={deleteChange}
        open={deleteChange !== null}
        onOpenChange={(open) => !open && setDeleteChange(null)}
        title="Delete this entry"
        destructive
        onApplied={() => onDeleted(parentOf(entry.dn))}
        onDeleteWithContents={
          entry.hasChildren && onReviewChangeset && configHere !== "root"
            ? () => setSubtreeRequests((n) => n + 1)
            : undefined
        }
      />
    </div>
  );
}

/**
 * Which actions this entry shows in its bar rather than in "More".
 *
 * Read from what the entry is, not from a setting: a group is opened to see or
 * change who is in it, an account to reset its password or to see the groups
 * that name it, a container to add something under it. Two or three at most,
 * so the bar fits beside Edit and Delete on a laptop screen.
 */
export function contextualActions(entry: EntryView, canSetPassword: boolean) {
  const classes = new Set((entry.objectClasses ?? []).map((c) => c.toLowerCase()));
  const group = (entry.membershipAttributes ?? []).length > 0;
  const account =
    !group &&
    ["person", "inetorgperson", "posixaccount", "account", "simplesecurityobject"].some((c) =>
      classes.has(c),
    );
  const container =
    !group &&
    !account &&
    (entry.hasChildren === true ||
      ["organizationalunit", "organization", "domain", "dcobject", "container", "nscontainer"].some(
        (c) => classes.has(c),
      ));
  return {
    members: group,
    addMember: group,
    password: account && canSetPassword,
    // Behind More, for an entry that is not obviously an account but whose
    // classes permit a password all the same. Not on an OU or a group, where
    // "set the password of ou=people" is nothing anyone means.
    // organizationalUnit permits userPassword (RFC 4519), so the class
    // rules alone would offer it on every OU: containers are left out too.
    passwordPermitted:
      !group &&
      !container &&
      [...(entry.requirements?.must ?? []), ...(entry.requirements?.may ?? [])].some(
        (a) => a.toLowerCase() === "userpassword",
      ),
    referencedBy: account,
    child: container,
  };
}

function ExportButton({ dn }: { dn: string }) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<"ldif" | "ansible" | "outline" | "yaml">("ldif");
  const [scope, setScope] = useState<"base" | "one" | "sub">("base");
  const [operational, setOperational] = useState(false);
  const [sensitive, setSensitive] = useState(false);

  const download = () => {
    const params = new URLSearchParams({ dn, scope });
    if (format === "ldif" || format === "yaml") {
      // Both carry attribute values, so both have something to withhold. An
      // outline does not, which is why it is not in this branch.
      // Neither option exists for a playbook: it never enforces an attribute
      // the directory owns, and it never carries a secret into a repository.
      params.set("includeOperational", String(operational));
      params.set("includeSensitive", String(sensitive));
    }
    // A plain navigation, so the browser's own download handling applies and
    // the session cookie goes with it.
    window.location.href = `/api/v1/export/${format}?${params.toString()}`;
    setOpen(false);
  };

  return (
    <>
      <ActionTrigger icon={<Download />} onSelect={() => setOpen(true)}>
        Export…
      </ActionTrigger>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Export</DialogTitle>
            <DialogDescription className="font-dn">{safeText(dn)}</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <Label>Format</Label>
              <Select value={format} onValueChange={(v) => setFormat(v as typeof format)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ldif">LDIF — the entries as they are</SelectItem>
                  <SelectItem value="ansible">
                    Ansible playbook — tasks that enforce them
                  </SelectItem>
                  <SelectItem value="outline">
                    Outline — the shape of the subtree
                  </SelectItem>
                  <SelectItem value="yaml">
                    YAML — the tree and its values, for an editor
                  </SelectItem>
                </SelectContent>
              </Select>
              {format === "ansible" ? (
                <p className="text-xs text-muted-foreground">
                  Each entry becomes a task that creates it and a task that sets
                  its attributes to exactly these values, ordered parent first.
                  Running it against a directory whose entries differ will change
                  them.
                </p>
              ) : null}
              {format === "yaml" ? (
                <p className="text-xs text-muted-foreground">
                  The entries and what they hold, nested as the tree they form,
                  so an editor folds a subtree to one line and colours the
                  values. Every attribute is a list even where the schema says
                  one value, so a second value never looks like a type change in
                  the diff. Nothing reads it back — LDIF is the format with a
                  specification and a changetype.
                </p>
              ) : null}
              {format === "outline" ? (
                <p className="text-xs text-muted-foreground">
                  The same entries drawn as the tree they form, with what each
                  one is and how much sits below it. For reading and for pasting
                  into a ticket — it is not LDIF and cannot be applied, because
                  LDIF reads a leading space as a continuation of the line above
                  and an indented tree would stop being a document you can
                  import.
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label>Scope</Label>
              <Select value={scope} onValueChange={(v) => setScope(v as typeof scope)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="base">This entry only</SelectItem>
                  <SelectItem value="one">This entry's children</SelectItem>
                  <SelectItem value="sub">The whole subtree</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {format === "outline" ? (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                An outline shows where entries sit, never what they hold, so no
                attribute of any kind reaches the file. YAML carries values and
                is offered the same choices as LDIF.
              </p>
            ) : format === "ansible" ? (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                Operational attributes and attributes the directory owns are
                left out, because a task enforcing one fails on every run.
                Sensitive attributes are left out with no way to include them: a
                playbook is a file destined for a repository.
              </p>
            ) : (
              <>
            <label className="flex items-start gap-2.5 text-sm">
              <Checkbox
                checked={operational}
                onCheckedChange={(v) => setOperational(v === true)}
                className="mt-0.5"
              />
              <span>
                Include operational attributes
                <span className="block text-xs text-muted-foreground">
                  The directory owns these and will refuse to import them back.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-sm">
              <Checkbox
                checked={sensitive}
                onCheckedChange={(v) => setSensitive(v === true)}
                className="mt-0.5"
              />
              <span>
                Include password hashes
                <span className="block text-xs text-muted-foreground">
                  Hashes only, and only where the value carries its storage
                  scheme. A password held in the clear, a replication bind
                  password inside <code className="font-mono">olcSyncrepl</code>, a
                  database encryption key: those are never written to a file,
                  whatever this is set to, and the export names any it held
                  back. An export ends up in tickets and repositories; leave
                  this off unless you are recreating the entry elsewhere.
                </span>
              </span>
            </label>
              </>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={download}>
              <Download />
              Download
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* --- read mode ------------------------------------------------------------ */

function EntryReader({
  entry,
  onNavigate,
}: {
  entry: EntryView;
  onNavigate: (dn: string) => void;
}) {
  const groups = useMemo(() => groupAttributes(entry.attributes), [entry.attributes]);

  return (
    <div className="space-y-6">
      {groups.map((group) =>
        group.items.length ? (
          <section key={group.title}>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {group.title}
            </h3>
            <dl className="divide-y divide-border rounded-lg border border-border">
              {group.items.map((attr) => (
                <AttributeRow key={attr.name} attr={attr} onNavigate={onNavigate} />
              ))}
            </dl>
          </section>
        ) : null,
      )}
    </div>
  );
}

/**
 * How many values of one attribute are drawn before the rest are asked for.
 *
 * Almost every attribute has one or two. A schema entry has a thousand: where a
 * server's subschema subentry is the schema itself, attributeTypes holds one
 * value per definition the server knows. Drawing them all costs seconds, and
 * nobody reads past the first screen.
 */
const valuesShownAtFirst = 50;

function AttributeRow({
  attr,
  onNavigate,
}: {
  attr: EntryAttribute;
  onNavigate: (dn: string) => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? attr.values : attr.values.slice(0, valuesShownAtFirst);

  return (
    <div className="grid grid-cols-1 gap-1 px-3 py-2 sm:grid-cols-[minmax(11rem,15rem)_1fr] sm:gap-4">
      <dt className="flex items-start gap-1.5 pt-0.5">
        {attr.kind.desc ? (
          // Underlined, so there is something to hover. A description sitting in
          // a title attribute with no affordance is a description nobody reads.
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="cursor-help font-dn font-medium underline decoration-dotted decoration-muted-foreground/50 underline-offset-4">
                {safeText(attr.name)}
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">
              <p className="text-xs leading-relaxed">{attr.kind.desc}</p>
              {attr.kind.syntaxLabel ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {attr.kind.syntaxLabel}
                </p>
              ) : null}
            </TooltipContent>
          </Tooltip>
        ) : (
          <span className="font-dn font-medium" title={attr.kind.syntaxLabel ?? undefined}>
            {safeText(attr.name)}
          </span>
        )}
        {attr.required ? (
          <span className="text-destructive" title="Required by an object class">
            *
          </span>
        ) : null}
        {attr.kind.known === false ? (
          <Badge variant="warning" title="Not defined in this server's schema">
            ?
          </Badge>
        ) : null}
        {attr.kind.readOnly ? <Lock className="mt-0.5 size-3 text-muted-foreground" /> : null}
      </dt>
      <dd className="min-w-0 space-y-1">
        {attr.withheld ? (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Ban className="size-3.5" />
            <span>
              {attr.valueCount === 1
                ? "set, and withheld"
                : `${attr.valueCount ?? 0} values, withheld`}
            </span>
            {/*
              The scheme, where the value carries one. It is the one part of a
              stored password worth seeing — it says whether the directory is
              still handing out crypt(3) hashes — and it is not itself a secret.
              The server reads it off the value; the hash never leaves it.
            */}
            {(attr.valueSchemes ?? []).map((scheme, i) =>
              scheme !== "" ? (
                <Badge key={`s${i}`} variant="secondary" className="font-dn">
                  {scheme}
                </Badge>
              ) : (
                // No prefix is not "unknown". RFC 2307 says an unprefixed
                // userPassword is the cleartext password, so saying nothing
                // here would hide the worst case behind the same blank the
                // best case leaves.
                <Badge key={`s${i}`} variant="destructive" title="No {scheme} prefix">
                  stored in the clear
                </Badge>
              ),
            )}
            <span className="text-xs">
              (a secret; Alder never sends it to the browser)
            </span>
          </div>
        ) : (
          <>
            {shown.map((value, i) => (
              <ValueDisplay
                key={i}
                value={value}
                kindName={attr.kind.kind}
                revealed={revealed}
                onReveal={() => setRevealed(true)}
                onNavigate={onNavigate}
              />
            ))}
            {!showAll && attr.values.length > shown.length ? (
              <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>
                Show all {attr.values.length} values
              </Button>
            ) : null}
          </>
        )}
        {attr.values.length === 0 && !attr.withheld ? (
          <span className="text-sm italic text-muted-foreground">no values</span>
        ) : null}
        {/*
          Why there is no field for this in the editor, said here rather than
          left to be discovered by its absence. An attribute shown and not
          editable, with nothing saying why, is the dead end the audit walked
          into from the other direction.
        */}
        {attr.kind.elsewhere ? (
          <p className="text-xs text-muted-foreground">{safeText(attr.kind.elsewhere)}</p>
        ) : null}
      </dd>
    </div>
  );
}

function ValueDisplay({
  value,
  kindName,
  revealed,
  onReveal,
  onNavigate,
}: {
  value: AttributeValue;
  kindName: string;
  revealed: boolean;
  onReveal: () => void;
  onNavigate: (dn: string) => void;
}) {
  if (kindName === "dn" && value.text) {
    return (
      <button
        type="button"
        className="block max-w-full truncate text-left font-dn text-primary hover:underline"
        onClick={() => onNavigate(value.text as string)}
        title={`Go to ${safeText(value.text)}`}
      >
        {safeText(value.text)}
      </button>
    );
  }

  if (kindName === "image" && value.base64) {
    return (
      <img
        src={`data:image/jpeg;base64,${value.base64}`}
        alt=""
        className="max-h-32 rounded-md border border-border"
      />
    );
  }

  if (value.base64 !== undefined) {
    return (
      <div className="flex items-center gap-2">
        <span className="font-dn text-muted-foreground">{displayText(value)}</span>
        {revealed ? (
          <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
            {value.base64.slice(0, 96)}
            {value.base64.length > 96 ? "…" : ""}
          </code>
        ) : (
          <Button variant="ghost" size="sm" onClick={onReveal} className="h-6 text-xs">
            show base64
          </Button>
        )}
      </div>
    );
  }

  const text = value.text ?? "";
  if (kindName === "time") {
    const pretty = formatGeneralizedTime(text);
    if (pretty) {
      return (
        <span className="text-sm">
          {pretty} <span className="font-dn text-muted-foreground">({safeText(text)})</span>
        </span>
      );
    }
  }
  if (kindName === "boolean") {
    return (
      <Badge variant={text.toUpperCase() === "TRUE" ? "success" : "outline"}>
        {safeText(text)}
      </Badge>
    );
  }

  return <span className="block whitespace-pre-wrap break-words font-dn">{safeText(text)}</span>;
}

/*
 * Operational is not one group but two, and calling it one was wrong.
 *
 * "The directory owns these" is true of entryUUID and nsUniqueId, which carry
 * NO-USER-MODIFICATION and which a server refuses to let you write. It is not
 * true of nsAccountLock, of accountUnlockTime, or of an OpenLDAP ppolicy
 * pwdAccountLockedTime: the directory keeps those, and the directory also
 * expects an administrator to set them. Filing them under "the directory owns
 * these" told somebody trying to lock an account that they could not.
 *
 * The split is on readOnly, which is the flag that actually means owned.
 */
export function groupAttributes(attributes: EntryAttribute[]) {
  return [
    // `elsewhere` is excluded from both of these, not only from the
    // operational pair. olcAccess is an ordinary attribute of an OpenLDAP
    // database entry -- not operational at all -- so filtering it out of the
    // operational groups alone rendered it twice: once under Optional with
    // no explanation, and once under its own heading with one.
    {
      title: "Required",
      items: attributes.filter((a) => a.required && !a.kind.operational && !a.kind.elsewhere),
    },
    {
      title: "Optional",
      items: attributes.filter((a) => !a.required && !a.kind.operational && !a.kind.elsewhere),
    },
    {
      title: "Operational — kept by the directory, yours to set",
      items: attributes.filter(
        (a) => a.kind.operational && !a.kind.readOnly && !a.kind.elsewhere,
      ),
    },
    {
      title: "Operational — the directory owns these",
      items: attributes.filter((a) => a.kind.operational && a.kind.readOnly),
    },
    {
      // Writable, and Alder still does not offer a field for it. Its own
      // heading rather than a footnote under "yours to set", because "yours
      // to set" and "not editable here" in the same group is the
      // contradiction this whole split exists to remove.
      title: "Shown here, edited elsewhere",
      items: attributes.filter((a) => a.kind.elsewhere !== undefined && !a.kind.readOnly),
    },
  ];
}

/**
 * Which attributes changed in the directory under an open editor.
 *
 * `original` is the frozen baseline the edit is computed against, `current`
 * is what the directory holds now, and `draft` is what the operator has
 * typed.
 *
 * An operational attribute counts only if the draft touches it. Those are
 * moved by the server -- a failed bind bumps passwordRetryCount and
 * retryCountResetTime on 389 DS with nobody touching anything -- and the
 * banner this feeds is about a second administrator. Warning that applying
 * will "overwrite the newer values" of an attribute the pending change does
 * not mention is a warning about nothing, in front of somebody who was
 * editing a description while the account's owner mistyped their password.
 *
 * If the draft does touch one, it is a real collision and the banner is
 * exactly right.
 */
export function driftedAttributes(
  original: Draft,
  current: Draft,
  draft: Draft,
  operational: Set<string>,
): string[] {
  const same = (a?: string[], b?: string[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  const names = new Set([...Object.keys(original), ...Object.keys(current)]);
  return [...names].filter((name) => {
    if (same(original[name], current[name])) return false;
    if (!operational.has(name.toLowerCase())) return true;
    return !same(draft[name], original[name]);
  });
}

/* --- edit mode ------------------------------------------------------------ */

function EntryEditor({
  entry,
  onDone,
  onNavigate,
}: {
  entry: EntryView;
  onDone: () => void;
  onNavigate: (dn: string) => void;
}) {
  // What the editor offers a field for, and the same rule snapshot() uses:
  // the server's refusal (readOnly), a withheld secret, or Alder's own
  // decision not to write this one. Operational is not on the list. An
  // operational attribute the server says a client may set -- nsAccountLock,
  // accountUnlockTime, an OpenLDAP pwdAccountLockedTime -- is the attribute
  // an administrator most often needs to change by hand, and it was the one
  // the editor refused to show.
  const editable = useMemo(
    () =>
      entry.attributes.filter(
        (a) => !a.kind.readOnly && !a.withheld && !a.kind.elsewhere,
      ),
    [entry.attributes],
  );

  // An attribute whose values cannot round-trip as text is shown but not
  // edited. Offering a text box for a JPEG is how a JPEG gets destroyed.
  const binaryAttrs = editable.filter((a) => a.values.some((v) => v.base64 !== undefined));
  const textAttrs = editable.filter((a) => !a.values.some((v) => v.base64 !== undefined));

  // The baseline is captured once, when editing begins, and never updated.
  //
  // Deriving it from the live query instead meant that any background refetch
  // -- a window focus is enough -- produced a new attributes array and silently
  // reset the form, discarding whatever the user had typed. The entry the user
  // started from is the entry the change is computed against; drift is
  // reported below rather than applied behind their back.
  const queryClient = useQueryClient();
  const pickerBase = useMemo(() => {
    const info = queryClient.getQueryData<SessionInfo>(["session"]);
    const contexts = info?.capabilities?.namingContexts ?? [];
    return (
      contexts.find((c) => entry.dn.toLowerCase().endsWith(c.toLowerCase())) ??
      contexts[0]
    );
  }, [queryClient, entry.dn]);

  // What the configuration model says about this entry, when it is one of the
  // server's own. The editor marks its fields from it and blocks nothing: the
  // model states what Alder changes, and the directory decides what it takes.
  const inConfig = inConfigTree(queryClient.getQueryData<SessionInfo>(["session"]), entry.dn);
  const configModel = useQuery({
    queryKey: ["config-entry", entry.dn],
    enabled: inConfig,
    retry: false,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => unwrap(await api.GET("/config/entry", { params: { query: { dn: entry.dn } } })),
  });
  const configMarks = useMemo(() => {
    const marks = new Map<string, ConfigMark>();
    for (const a of configModel.data?.attributes ?? []) {
      marks.set(a.name.toLowerCase(), {
        mutability: a.mutability,
        restartRequired: a.restartRequired === true,
        excluded: a.excluded === true,
      });
    }
    return marks;
  }, [configModel.data]);
  const markFor = (name: string) => configMarks.get(name.toLowerCase());

  const [original] = useState<Draft>(() => snapshot(entry.attributes));
  const [draft, setDraft] = useState<Draft>(() => snapshot(entry.attributes));
  const [added, setAdded] = useState<string[]>([]);
  const [change, setChange] = useState<ChangeRequest | null>(null);

  // If the entry changed in the directory while it was being edited, say so.
  // Applying regardless is legitimate -- a replace says what the attribute ends
  // up as -- but the user should know they are overwriting someone.
  //
  // "Someone" is the word that decides what counts. The banner exists for a
  // second administrator, and the settable operational attributes that the
  // editor now offers are moved by the *server*: a failed bind bumps
  // passwordRetryCount and retryCountResetTime on 389 DS with nobody
  // touching anything. Reporting that as a concurrent edit would put a
  // warning about overwriting a colleague in front of somebody editing a
  // description while the account's owner mistyped their password twice --
  // and the pending change does not mention those attributes at all, because
  // computeMods only emits what the draft actually changed.
  //
  // Unless the draft *has* changed one, in which case it is a genuine
  // collision and the warning is exactly right.
  const operationalNames = useMemo(
    () =>
      new Set(
        entry.attributes.filter((a) => a.kind.operational).map((a) => a.name.toLowerCase()),
      ),
    [entry.attributes],
  );
  const drifted = useMemo(
    () => driftedAttributes(original, snapshot(entry.attributes), draft, operationalNames),
    [entry.attributes, original, draft, operationalNames],
  );

  const available = useMemo(() => {
    const present = new Set(
      [...entry.attributes.map((a) => a.name.toLowerCase()), ...added.map((a) => a.toLowerCase())],
    );
    const candidates = [
      ...(entry.requirements?.must ?? []),
      ...(entry.requirements?.may ?? []),
      // Operational attributes belong to no object class, so must and may
      // never mention them and an entry that has never been locked offered no
      // way to lock it. The server says which of them a client may set.
      ...(entry.requirements?.settableOperational ?? []),
    ];
    return candidates.filter((name) => !present.has(name.toLowerCase())).sort();
  }, [entry.attributes, entry.requirements, added]);

  /*
   * The descriptions that say something about the attribute they are on.
   *
   * A DESC repeated across the entry is a category label, not a description.
   * One server answers "Netscape defined attribute type" for a hundred and
   * forty-nine of the attributes on cn=config, which pushes the one genuinely
   * useful line — "Check CRL when opening outbound TLS connections. Valid
   * options are none, peer, all." — off the screen behind its own boilerplate.
   *
   * So a description is shown beside the field when it belongs to exactly one
   * attribute here, and stays on the name's tooltip otherwise. Nothing the
   * server said is discarded; the repeated ones simply stop crowding out the
   * ones that were worth reading.
   */
  const distinctiveDescs = useMemo(() => {
    const counts = new Map<string, number>();
    const bump = (d?: string) => {
      if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
    };
    for (const a of editable) bump(a.kind.desc);
    // Attributes being added are on screen too, and they are where a
    // description is wanted most: it is being set for the first time, by
    // somebody who reached for the picker because they did not already know it.
    for (const name of added) {
      const folded = name.toLowerCase();
      bump(entry.candidateKinds?.find((k) => k.name.toLowerCase() === folded)?.desc);
    }
    const once = new Set<string>();
    for (const [desc, n] of counts) if (n === 1) once.add(desc);
    return once;
  }, [editable, added, entry.candidateKinds]);

  const mods = useMemo(
    () => computeMods(original, draft, added),
    [original, draft, added],
  );

  /*
   * Leaving with edits pending asks first.
   *
   * Clicking another node in the tree used to unmount this editor and drop
   * whatever had been typed, with no prompt and no way back. The router asks
   * this editor before any navigation that leaves the entry -- the tree, a
   * link, the palette, the browser's Back -- and the browser asks before a
   * reload or a closed tab. Staying on the entry (the LDIF toggle, a dialog)
   * is not leaving and is never interrupted.
   *
   * `leaving` is set once the change has applied: the editor navigates to
   * where the entry now is, and that is not an edit being abandoned.
   */
  const leaving = useRef(false);
  const pending = useRef(0);
  pending.current = mods.length;
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      !leaving.current &&
      pending.current > 0 &&
      leavesEntry(current.search as AppSearch, next.search as AppSearch),
    enableBeforeUnload: () => !leaving.current && pending.current > 0,
    withResolver: true,
  });

  /*
   * The schema's opinion about an attribute, present on the entry or not.
   *
   * The second lookup is the one that matters. An attribute being added is by
   * definition not on the entry yet, so searching only what is there returned
   * nothing every time and the editor fell back to "not in the schema" with a
   * plain text box — for an attribute the schema describes perfectly well.
   */
  /**
   * The sticky review bar sits over the bottom of the page. On a phone a field
   * near the bottom was focused, scrolled just into the viewport by the
   * browser, and then half-hidden under the bar while being typed into. The
   * scroll margin covers focusing by keyboard; this covers the rest, after
   * the browser's own scroll and the on-screen keyboard have settled.
   */
  const bar = useRef<HTMLDivElement>(null);
  const keepClearOfBar = (e: React.SyntheticEvent) => {
    const field = e.target;
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
    requestAnimationFrame(() => {
      const top = bar.current?.getBoundingClientRect().top;
      if (top === undefined) return;
      const visible = Math.min(top, window.visualViewport?.height ?? window.innerHeight);
      const r = field.getBoundingClientRect();
      if (r.bottom > visible - 8) scrollerOf(field).scrollBy({ top: r.bottom - visible + 16 });
    });
  };

  const kindOf = (name: string) => {
    const folded = name.toLowerCase();
    return (
      entry.attributes.find((a) => a.name.toLowerCase() === folded)?.kind ??
      entry.candidateKinds?.find((k) => k.name.toLowerCase() === folded)
    );
  };

  return (
    <div
      className="space-y-5 [&_input]:scroll-mb-24 [&_textarea]:scroll-mb-24"
      onFocus={keepClearOfBar}
      onInput={keepClearOfBar}
    >
      <div className="rounded-md border border-primary/30 bg-primary/6 px-3 py-2 text-sm">
        Editing. Nothing is sent until you review the LDIF and confirm it.
      </div>

      {inConfig ? (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
          This is the server's own configuration, not directory data. Every attribute the object
          classes permit is offered here and the server decides what it accepts — some settings
          take effect immediately, some only at the next start, and some are accepted and then
          stop the server from starting. Which ones Alder has proved it can write, and which need
          a restart, is marked on the fields below, and{" "}
          <span className="font-medium">Snapshots &amp; drift → Configuration</span> is where a
          difference from a capture becomes a change.
        </div>
      ) : null}

      {drifted.length ? (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
          This entry changed in the directory since you started editing:{" "}
          <span className="font-mono">{drifted.join(", ")}</span>. Your edits are
          intact; applying them will overwrite the newer values.
        </div>
      ) : null}

      <div className="space-y-4">
        {textAttrs.map((attr) => (
          <AttributeEditor
            key={attr.name}
            name={attr.name}
            kind={attr.kind}
            required={attr.required === true}
            values={draft[attr.name] ?? []}
            pickerBase={pickerBase}
            distinctiveDescs={distinctiveDescs}
            configMark={markFor(attr.name)}
            onChange={(values) => setDraft((d) => ({ ...d, [attr.name]: values }))}
          />
        ))}

        {added.map((name) => (
          <AttributeEditor
            key={name}
            name={name}
            kind={
              kindOf(name) ?? {
                name,
                kind: "string" as const,
                known: false,
              }
            }
            required={(entry.requirements?.must ?? []).includes(name)}
            values={draft[name] ?? [""]}
            pickerBase={pickerBase}
            distinctiveDescs={distinctiveDescs}
            configMark={markFor(name)}
            isNew
            onRemove={() => {
              setAdded((a) => a.filter((n) => n !== name));
              setDraft((d) => {
                const next = { ...d };
                delete next[name];
                return next;
              });
            }}
            onChange={(values) => setDraft((d) => ({ ...d, [name]: values }))}
          />
        ))}
      </div>

      {binaryAttrs.length ? (
        <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Not editable here because their values are binary:{" "}
          <span className="font-mono">
            {binaryAttrs.map((a) => a.name).join(", ")}
          </span>
          . Change them by importing LDIF, where the encoding is explicit.
        </div>
      ) : null}

      <AddAttribute
        available={available}
        onAdd={(name) => {
          setAdded((a) => [...a, name]);
          setDraft((d) => ({ ...d, [name]: [""] }));
        }}
      />

      <div
        ref={bar}
        className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-border bg-background/95 py-3 backdrop-blur"
      >
        <p className="text-sm text-muted-foreground">
          {mods.length === 0
            ? "Nothing has changed yet."
            : `${mods.length} modification${mods.length === 1 ? "" : "s"} pending.`}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onDone}>
            Cancel
          </Button>
          <Button
            disabled={mods.length === 0}
            onClick={() => setChange({ dn: entry.dn, type: "modify", mods })}
          >
            Review {mods.length || ""} change{mods.length === 1 ? "" : "s"}
          </Button>
        </div>
      </div>

      <ChangeDialog
        change={change}
        open={change !== null}
        onOpenChange={(open) => !open && setChange(null)}
        // Staged is kept, not lost: the edits now live in the changeset, so
        // the editor closes and leaving the entry no longer asks.
        onStaged={() => {
          leaving.current = true;
          onDone();
        }}
        onApplied={(result) => {
          leaving.current = true;
          onDone();
          // Where the entry actually is, which is not always where it was
          // addressed: a server may put its own position into the name.
          onNavigate(result.storedDn ?? result.dn);
        }}
      />

      <Dialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Leave with unsaved edits?</DialogTitle>
            <DialogDescription>
              {mods.length === 1 ? "1 modification" : `${mods.length} modifications`} to{" "}
              <span className="font-dn">{safeText(rdnOf(entry.dn))}</span>{" "}
              {mods.length === 1 ? "has" : "have"} not been
              reviewed or applied. Leaving this entry discards them, unless you stage them
              in the changeset first.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" autoFocus onClick={() => blocker.reset?.()}>
              Keep editing
            </Button>
            {/*
              Staging is not applying: the changeset plans what it holds and
              shows the LDIF before anything is written, as the review here
              would have.
            */}
            <Button
              variant="outline"
              onClick={() => {
                changeset.add(
                  { dn: entry.dn, type: "modify", mods },
                  `Edit ${rdnOf(entry.dn)}: ${mods.length === 1 ? "1 modification" : `${mods.length} modifications`}`,
                );
                leaving.current = true;
                blocker.proceed?.();
              }}
            >
              <ListChecks />
              Stage in changeset and leave
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                leaving.current = true;
                blocker.proceed?.();
              }}
            >
              Discard and leave
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The nearest ancestor that scrolls vertically, or the window. */
function scrollerOf(el: HTMLElement): HTMLElement | Window {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if ((y === "auto" || y === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return window;
}

/* --- rename --------------------------------------------------------------- */

function RenameDialog({
  entry,
  open,
  onOpenChange,
  onRenamed,
  searchBase,
}: {
  entry: EntryView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRenamed: (dn: string) => void;
  /** Where the parent picker searches: the naming context the entry sits in. */
  searchBase: string;
}) {
  const [newRdn, setNewRdn] = useState(rdnOf(entry.dn));
  const [deleteOld, setDeleteOld] = useState(true);
  const [parent, setParent] = useState(parentOf(entry.dn));
  const [picking, setPicking] = useState(false);
  const [change, setChange] = useState<ChangeRequest | null>(null);

  useEffect(() => {
    if (open) {
      setNewRdn(rdnOf(entry.dn));
      setParent(parentOf(entry.dn));
      setDeleteOld(true);
    }
  }, [open, entry.dn]);

  const plan = planRename({ dn: entry.dn, newRdn, deleteOldRdn: deleteOld, parent });
  // "Nothing changes" is the state the dialog opens in; saying so in red
  // before anything was typed would read as a mistake already made.
  const untouched = newRdn === rdnOf(entry.dn) && parent === parentOf(entry.dn);
  const rdnIssue = !plan.ok && plan.field === "rdn" && !untouched ? plan.message : null;
  const parentIssue = !plan.ok && plan.field === "parent" ? plan.message : null;
  const review = () => {
    if (plan.ok) setChange(plan.change);
  };

  return (
    <>
      <Dialog open={open && change === null} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename or move</DialogTitle>
            <DialogDescription className="font-dn">{safeText(entry.dn)}</DialogDescription>
          </DialogHeader>
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault();
              review();
            }}
          >
            <DialogBody className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="newrdn">New RDN</Label>
                <Input
                  id="newrdn"
                  value={newRdn}
                  className="font-dn"
                  onChange={(e) => setNewRdn(e.target.value)}
                  placeholder="cn=new name"
                  aria-invalid={rdnIssue ? true : undefined}
                  aria-describedby="newrdn-hint"
                />
                <p
                  id="newrdn-hint"
                  className={cn("text-xs", rdnIssue ? "text-destructive" : "text-muted-foreground")}
                >
                  {rdnIssue ?? (
                    <>
                      One RDN, written as <code className="font-mono">attribute=value</code>.
                    </>
                  )}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="newsuperior">Parent</Label>
                <div className="flex gap-2">
                  <Input
                    id="newsuperior"
                    value={parent}
                    className="font-dn"
                    onChange={(e) => setParent(e.target.value)}
                    aria-invalid={parentIssue ? true : undefined}
                    aria-describedby="newsuperior-hint"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setPicking(true)}
                    aria-haspopup="dialog"
                  >
                    <FolderSearch />
                    Choose…
                  </Button>
                </div>
                <p
                  id="newsuperior-hint"
                  className={cn("text-xs", parentIssue ? "text-destructive" : "text-muted-foreground")}
                >
                  {parentIssue ??
                    (plan.ok && plan.moves ? (
                      <>
                        Moves the entry to{" "}
                        <span className="font-dn">{safeText(plan.target)}</span>.{" "}
                        <button
                          type="button"
                          className="underline underline-offset-2 hover:text-foreground"
                          onClick={() => setParent(parentOf(entry.dn))}
                        >
                          Keep the current parent
                        </button>
                      </>
                    ) : (
                      "The current parent. Change it, or choose another container, to move the entry."
                    ))}
                </p>
              </div>
              <label className="flex items-start gap-2.5 text-sm">
                <Checkbox
                  checked={deleteOld}
                  onCheckedChange={(v) => setDeleteOld(v === true)}
                  className="mt-0.5"
                />
                <span>
                  Remove the old RDN value
                  <span className="block text-xs text-muted-foreground">
                    With this off, the entry keeps its previous naming value as an
                    ordinary attribute.
                  </span>
                </span>
              </label>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!plan.ok}>
                {plan.ok && plan.moves ? "Review the move" : "Review the change"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DnPicker
        open={picking}
        onOpenChange={setPicking}
        baseDn={searchBase}
        title="Move to which container?"
        suggestedFilter={containerFilter}
        restrictionLabel="containers"
        unavailable={(dn) =>
          isAtOrBelow(dn, entry.dn)
            ? normalDn(dn) === normalDn(entry.dn)
              ? "this entry"
              : "below this entry"
            : null
        }
        onPick={(dn) => setParent(dn)}
      />

      <ChangeDialog
        change={change}
        open={change !== null}
        onOpenChange={(o) => {
          if (!o) {
            setChange(null);
            onOpenChange(false);
          }
        }}
        title={change?.type === "modrdn" && change.newSuperior ? "Move this entry" : "Rename this entry"}
        onApplied={(result) => onRenamed(result.dn)}
      />
    </>
  );
}

