import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderSearch, KeyRound, Loader2, Plus } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeRequest, EntryTemplate, SearchResultEntry, SessionInfo } from "@/lib/api";
import { addedValue, allocationLine, busiestParent, newLabel, templatesFor, inSentence } from "@/lib/templates";
import { joinGroupAs } from "@/lib/member-of";
import { changeset } from "@/lib/changeset";
import { clampLength, DEFAULT_LENGTH, generatePassword } from "@/lib/password";
import { useNewFromTemplateRequest } from "@/lib/intent";
import { rdnOf } from "@/lib/values";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui";
import { CopyButton } from "@/components/ldif-block";
import { groupFilter } from "@/features/group-members";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  scrollRegionProps,
  useOverflowing,
} from "@/components/ui/dialog";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { DnPicker } from "@/components/dn-picker";
import { safeText } from "@/lib/display";

export const templatesKey = ["templates"] as const;

/** The templates this Alder offers, checked against this directory. */
export function useTemplates() {
  return useQuery({
    queryKey: templatesKey,
    queryFn: async () => unwrap(await api.GET("/templates")),
    // Templates are read when Alder starts and the schema does not change
    // under a session.
    staleTime: Infinity,
  });
}

/**
 * "New user" / "New group": the button on a view's header, offered when a
 * template for that view fits this server.
 */
export function NewFromTemplateButton({
  view,
  defaultParent,
  onCreated,
  onReviewChangeset,
}: {
  view: string;
  /** The naming context the view is listing; "Create under" is worked out within it. */
  defaultParent: string;
  onCreated: (dn: string) => void;
  onReviewChangeset: () => void;
}) {
  const templates = useTemplates();
  const [open, setOpen] = useState(false);
  const offered = templatesFor(templates.data?.templates, view);
  if (offered.length === 0) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus />
        {newLabel(view)}
      </Button>
      <TemplateCreateDialog
        templates={offered}
        view={view}
        defaultParent={defaultParent}
        open={open}
        onOpenChange={setOpen}
        onCreated={onCreated}
        onReviewChangeset={onReviewChangeset}
      />
    </>
  );
}

/**
 * The jump palette's "New user" and "New group": the same dialog, mounted once
 * by the app shell so the command works from any page.
 */
export function NewFromTemplateHost({
  namingContexts,
  onCreated,
  onReviewChangeset,
}: {
  namingContexts: string[];
  onCreated: (dn: string) => void;
  onReviewChangeset: () => void;
}) {
  const templates = useTemplates();
  const [view, setView] = useState<string | null>(null);
  useNewFromTemplateRequest(setView);
  const offered = view ? templatesFor(templates.data?.templates, view) : [];
  if (!view || offered.length === 0) return null;
  return (
    <TemplateCreateDialog
      templates={offered}
      view={view}
      defaultParent={namingContexts[0] ?? ""}
      open
      onOpenChange={(o) => {
        if (!o) setView(null);
      }}
      onCreated={onCreated}
      onReviewChangeset={onReviewChangeset}
    />
  );
}

/**
 * Where most of a view's entries already live, read when the dialog opens:
 * the view's own search, a page of DNs, and the parent holding the most.
 */
function useBusiestParent(view: string, base: string, enabled: boolean) {
  const views = useQuery({
    queryKey: ["views"],
    queryFn: async () => unwrap(await api.GET("/views")),
    staleTime: Infinity,
    enabled,
  });
  const filter = views.data?.views.find((v) => v.id === view)?.filter;
  const found = useQuery({
    queryKey: ["template-parent", view, base, filter],
    enabled: enabled && filter !== undefined && base !== "",
    retry: false,
    staleTime: 60_000,
    queryFn: async () =>
      unwrap(
        await api.POST("/search", {
          body: { baseDn: base, scope: "sub", filter: filter ?? "", limit: 500, pageSize: 500, attributes: ["objectClass"] },
        }),
      ),
  });
  return found.data ? busiestParent(found.data.entries.map((e) => e.dn)) : null;
}

/** The groups a new user can be put in, with their names and GIDs. */
function useGroups(base: string, enabled: boolean) {
  return useQuery({
    queryKey: ["template-groups", base],
    enabled: enabled && base !== "",
    retry: false,
    staleTime: 60_000,
    queryFn: async () =>
      unwrap(
        await api.POST("/search", {
          body: {
            baseDn: base,
            scope: "sub",
            filter: groupFilter,
            limit: 1000,
            pageSize: 500,
            attributes: ["cn", "gidNumber", "objectClass"],
          },
        }),
      ),
  });
}

type GroupChoice = { dn: string; name: string; gid: string | null };

function groupChoices(entries: SearchResultEntry[] | undefined): GroupChoice[] {
  const first = (e: SearchResultEntry, name: string) =>
    e.attributes?.find((a) => a.name.toLowerCase() === name.toLowerCase())?.values[0]?.text ?? null;
  return (entries ?? [])
    .map((e) => ({ dn: e.dn, name: first(e, "cn") ?? rdnOf(e.dn), gid: first(e, "gidNumber") }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
}

/** Whether a template field is the primary group's number. */
function isPrimaryGroupField(name: string): boolean {
  return name.toLowerCase() === "gidnumber";
}

/**
 * Creating an entry from a template.
 *
 * Like the creation wizard, it composes an add change and hands it to the
 * same confirmation dialog every write goes through; it has no finish button
 * of its own. What it adds is the number: the server finds the next free
 * uidNumber or gidNumber when the form is reviewed, and the review says which
 * number and why. Closing the review comes back here with everything typed.
 */
export function TemplateCreateDialog({
  templates,
  view,
  defaultParent,
  open,
  onOpenChange,
  onCreated,
  onReviewChangeset,
}: {
  templates: EntryTemplate[];
  view: string;
  /** The naming context; the parent the dialog suggests is found within it. */
  defaultParent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (dn: string) => void;
  /** Where the dialog sends the operator when it has staged several changes. */
  onReviewChangeset: () => void;
}) {
  const usable = templates.filter((t) => t.usable);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  // Once somebody has typed or picked a parent, nothing found later replaces it.
  const [parentTouched, setParentTouched] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [picking, setPicking] = useState<string | null>(null);
  const [change, setChange] = useState<ChangeRequest | null>(null);
  const [allocated, setAllocated] = useState("");
  const [joining, setJoining] = useState<Set<string>>(new Set());
  const [groupNeedle, setGroupNeedle] = useState("");
  const [withPassword, setWithPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [staged, setStaged] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const [formRef, formOverflowing] = useOverflowing();

  const chosen = templates.find((t) => t.name === name) ?? usable[0];
  const forUsers = view === "users";
  const suggested = useBusiestParent(view, defaultParent, open);
  const groups = useGroups(defaultParent, open && forUsers);
  const choices = useMemo(() => groupChoices(groups.data?.entries), [groups.data]);
  const posixChoices = choices.filter((g) => g.gid !== null);

  useEffect(() => {
    if (!open) return;
    const first = usable[0];
    setName(first?.name ?? "");
    setParent(first?.parent ?? suggested ?? defaultParent);
    setParentTouched(false);
    setValues(defaults(first));
    setChange(null);
    setJoining(new Set());
    setGroupNeedle("");
    setWithPassword(false);
    setPassword("");
    setStaged(null);
    // Only when the dialog opens: a template list refetched while it is open
    // must not empty what has been typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The busiest parent arrives after the dialog has opened. It replaces the
  // suffix only while nobody has chosen anything, and never a template's own.
  useEffect(() => {
    if (open && suggested && !parentTouched && !chosen?.parent) setParent(suggested);
  }, [open, suggested, parentTouched, chosen?.parent]);

  const pick = (t: EntryTemplate) => {
    setName(t.name);
    if (t.parent) setParent(t.parent);
    else if (!parentTouched) setParent(suggested ?? defaultParent);
    // Values typed for a field the other template also has are kept.
    setValues((prev) => ({ ...defaults(t), ...keep(prev, t) }));
  };

  const extras = forUsers && (joining.size > 0 || (withPassword && password !== ""));

  /**
   * A user with groups or a password is more than one change: the add, then
   * one modification per group, then the password (an extended operation on
   * the entry the add creates). They go to the changeset together, in that
   * order, and the changeset plans them as one set -- nothing is written here.
   * The password is last because it is the one a server is likeliest to
   * refuse (389 DS over plaintext, a policy's quality check), and a refusal
   * stops the run: put first, it left the group joins unattempted.
   */
  const stageAll = async (add: ChangeRequest) => {
    const login = addedValue(add, "uid");
    const label = rdnOf(add.dn);
    const items: { change: ChangeRequest; label: string }[] = [{ change: add, label: `Create ${label}` }];
    const refused: string[] = [];
    for (const dn of joining) {
      const group = await queryClient.fetchQuery({
        queryKey: ["entry", dn],
        staleTime: 0,
        queryFn: async () => unwrap(await api.GET("/entry", { params: { query: { dn } } })),
      });
      const join = joinGroupAs({ dn: add.dn, login }, group);
      if (join.ok) items.push({ change: join.change, label: `Add ${label} to ${rdnOf(dn)}` });
      else refused.push(`${rdnOf(dn)}: ${join.message}`);
    }
    if (withPassword && password !== "") {
      items.push({ change: { dn: add.dn, type: "setpassword", newPassword: password }, label: `Set the password of ${label}` });
    }
    const outcome = changeset.addMany(items);
    if (outcome.staged === 0) {
      throw new Error(`The changeset has room for ${outcome.capacity} more changes, and this needs ${items.length}.`);
    }
    return refused;
  };

  const render = useMutation<
    { change: ChangeRequest; line: string; refused?: string[] },
    ApiFailure
  >({
    mutationFn: async () => {
      const res = unwrap(
        await api.POST("/templates/render", {
          body: { template: chosen?.name ?? "", parent: parent.trim(), values: nonEmpty(values) },
        }),
      );
      const line = allocationLine(res);
      if (!extras) return { change: res.change, line };
      return { change: res.change, line, refused: await stageAll(res.change) };
    },
    onSuccess: ({ change, line, refused }) => {
      setAllocated(line);
      if (refused === undefined) {
        setChange(change);
        return;
      }
      if (refused.length > 0) {
        // Said, not dropped: the rest is staged, and the operator decides.
        setStaged(`Staged, except: ${refused.join("; ")}`);
        return;
      }
      changeset.requestCheck();
      onOpenChange(false);
      onReviewChangeset();
    },
  });

  const missing = (chosen?.fields ?? []).some((f) => f.required && !(values[f.name] ?? "").trim());

  return (
    <>
      <Dialog open={open && change === null} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{chosen ? `New ${inSentence(chosen.title)}` : "New entry"}</DialogTitle>
            <DialogDescription>
              From a template. You review the exact change, with any number it takes from the
              directory, before anything is written.
            </DialogDescription>
          </DialogHeader>

          <form
            ref={formRef}
            {...scrollRegionProps(formOverflowing)}
            className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            onSubmit={(e) => {
              e.preventDefault();
              if (!missing && chosen) render.mutate();
            }}
          >
            {templates.length > 1 ? (
              <fieldset className="min-w-0 space-y-1.5">
                <legend className="mb-1.5 text-sm font-medium">Template</legend>
                {templates.map((t) => (
                  <label
                    key={t.name}
                    className={cn(
                      "flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-sm",
                      t.name === chosen?.name ? "border-primary bg-accent/40" : "border-border",
                      !t.usable && "cursor-not-allowed opacity-70",
                    )}
                  >
                    <input
                      type="radio"
                      name="template"
                      className="mt-1"
                      checked={t.name === chosen?.name}
                      disabled={!t.usable}
                      onChange={() => pick(t)}
                    />
                    <span>
                      <span className="font-medium">{safeText(t.title)}</span>
                      {t.description ? (
                        <span className="block text-xs text-muted-foreground">{safeText(t.description)}</span>
                      ) : null}
                      {!t.usable && t.problems?.length ? (
                        <span className="block text-xs text-warning-tint-foreground">
                          Not usable here: {safeText(t.problems.join("; "))}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : chosen?.description ? (
              <p className="text-sm text-muted-foreground">{safeText(chosen.description)}</p>
            ) : null}

            {chosen ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="template-parent">Create under</Label>
                  <div className="flex gap-2">
                    <Input
                      id="template-parent"
                      className="font-dn"
                      value={parent}
                      onChange={(e) => {
                        setParentTouched(true);
                        setParent(e.target.value);
                      }}
                      required
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Pick the parent entry"
                      onClick={() => setPicking("__parent")}
                    >
                      <FolderSearch />
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    The new entry is named {chosen.rdn}=… under this entry.
                    {!chosen.parent && !parentTouched && suggested && parent === suggested
                      ? ` Suggested because most ${view === "groups" ? "groups" : "users"} here live under it.`
                      : null}
                  </p>
                </div>

                {chosen.fields.map((f) =>
                  forUsers && isPrimaryGroupField(f.name) && posixChoices.length > 0 ? (
                    <PrimaryGroupField
                      key={f.name}
                      label={f.label}
                      required={f.required}
                      help={f.help}
                      value={values[f.name] ?? ""}
                      groups={posixChoices}
                      onChange={(v) => setValues((prev) => ({ ...prev, [f.name]: v }))}
                    />
                  ) : (
                  <div key={f.name} className="space-y-1.5">
                    <Label htmlFor={`template-field-${f.name}`}>
                      {f.label}
                      {f.required ? <span className="text-destructive"> *</span> : null}
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        id={`template-field-${f.name}`}
                        value={values[f.name] ?? ""}
                        // Text, not type=number: a number input's wheel and
                        // arrow keys change an ID while somebody scrolls.
                        inputMode={f.kind === "number" ? "numeric" : undefined}
                        pattern={f.kind === "number" ? "[0-9]*" : undefined}
                        className={f.kind === "dn" ? "font-dn" : undefined}
                        required={f.required}
                        onChange={(e) => setValues((prev) => ({ ...prev, [f.name]: e.target.value }))}
                      />
                      {f.kind === "dn" ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          aria-label={`Pick ${f.label}`}
                          onClick={() => setPicking(f.name)}
                        >
                          <FolderSearch />
                        </Button>
                      ) : null}
                    </div>
                    {f.help ? <p className="text-xs text-muted-foreground">{safeText(f.help)}</p> : null}
                  </div>
                  ),
                )}

                {forUsers && choices.length > 0 ? (
                  <GroupsField
                    groups={choices}
                    needle={groupNeedle}
                    onNeedle={setGroupNeedle}
                    chosen={joining}
                    onToggle={(dn) =>
                      setJoining((prev) => {
                        const next = new Set(prev);
                        if (next.has(dn)) next.delete(dn);
                        else next.add(dn);
                        return next;
                      })
                    }
                  />
                ) : null}

                {forUsers ? (
                  <InitialPassword
                    enabled={withPassword}
                    onEnabled={(on) => {
                      setWithPassword(on);
                      if (!on) setPassword("");
                    }}
                    password={password}
                    onPassword={setPassword}
                    plaintext={queryClient.getQueryData<SessionInfo>(["session"])?.tls === "plaintext"}
                  />
                ) : null}

                {chosen.allocates.length > 0 ? (
                  <p className="rounded-md border border-dashed p-2.5 text-xs text-muted-foreground">
                    {chosen.allocates.map((a) => a.attribute).join(" and ")}{" "}
                    {chosen.allocates.length === 1 ? "is" : "are"} the next free number in{" "}
                    {chosen.allocates.map((a) => `${a.from}–${a.to}`).join(" and ")}, found in the
                    directory when you review. It is not reserved: the review shows the number, and
                    applying is what takes it.
                  </p>
                ) : null}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                No template for this view fits this directory's schema.
              </p>
            )}

            {render.error ? <ErrorNote title="The change could not be prepared" error={render.error} /> : null}
            {staged ? (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-sm text-warning-tint-foreground">
                <span>{safeText(staged)}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    changeset.requestCheck();
                    onOpenChange(false);
                    onReviewChangeset();
                  }}
                >
                  Review the changeset
                </Button>
              </div>
            ) : null}
            <button type="submit" hidden />
          </form>

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={!chosen || missing || !parent.trim() || render.isPending || staged !== null || (withPassword && password === "")}
              onClick={() => render.mutate()}
            >
              {render.isPending ? <Loader2 className="animate-spin" /> : null}
              {extras ? "Stage and review" : "Review"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DnPicker
        open={picking !== null}
        onOpenChange={(o) => {
          if (!o) setPicking(null);
        }}
        baseDn={defaultParent}
        title={picking === "__parent" ? "Create under" : "Pick an entry"}
        suggestedFilter={picking === "__parent" ? "(objectClass=organizationalUnit)" : "(objectClass=person)"}
        restrictionLabel={picking === "__parent" ? "organizational units" : "people"}
        onPick={(dn) => {
          if (picking === "__parent") {
            setParentTouched(true);
            setParent(dn);
          }
          else if (picking) setValues((prev) => ({ ...prev, [picking]: dn }));
          setPicking(null);
        }}
      />

      <ChangeDialog
        change={change}
        open={change !== null}
        onOpenChange={(o) => {
          // Back to the form, with everything typed: the natural place to land
          // after reading the change and deciding something is wrong.
          if (!o) setChange(null);
        }}
        title={allocated ? `Create this entry (${allocated})` : "Create this entry"}
        onApplied={(result) => {
          setChange(null);
          onOpenChange(false);
          onCreated(result.storedDn ?? result.dn);
        }}
      />
    </>
  );
}

/**
 * The primary group, by name. The entry stores a gidNumber, and a bare number
 * is something to look up; the groups that carry one are listed by name with
 * their number, and "Another number" keeps the free-text box for a group this
 * directory does not hold.
 */
function PrimaryGroupField({
  label,
  required,
  help,
  value,
  groups,
  onChange,
}: {
  label: string;
  required?: boolean;
  help?: string;
  value: string;
  groups: GroupChoice[];
  onChange: (value: string) => void;
}) {
  const other = "__other";
  const match = groups.find((g) => g.gid === value);
  const [typing, setTyping] = useState(match === undefined && value !== "");
  const selected = typing ? other : (match?.dn ?? "");
  return (
    <div className="space-y-1.5">
      <Label htmlFor="template-primary-group">
        {label.replace(/ ID$/, "")}
        {required ? <span className="text-destructive"> *</span> : null}
      </Label>
      <Select
        value={selected}
        onValueChange={(v) => {
          if (v === other) {
            setTyping(true);
            return;
          }
          setTyping(false);
          onChange(groups.find((g) => g.dn === v)?.gid ?? "");
        }}
      >
        <SelectTrigger id="template-primary-group">
          <SelectValue placeholder="Choose a group" />
        </SelectTrigger>
        <SelectContent>
          {groups.map((g) => (
            <SelectItem key={g.dn} value={g.dn}>
              {safeText(g.name)} <span className="text-muted-foreground">(gidNumber {safeText(g.gid ?? "")})</span>
            </SelectItem>
          ))}
          <SelectItem value={other}>Another number…</SelectItem>
        </SelectContent>
      </Select>
      {typing ? (
        <Input
          aria-label={`${label}, as a number`}
          value={value}
          inputMode="numeric"
          pattern="[0-9]*"
          required={required}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : null}
      {help ? <p className="text-xs text-muted-foreground">{safeText(help)}</p> : null}
    </div>
  );
}

/**
 * Groups to put the new user in. Each becomes a modification of that group,
 * staged after the add, written the way the group names its members.
 */
function GroupsField({
  groups,
  needle,
  onNeedle,
  chosen,
  onToggle,
}: {
  groups: GroupChoice[];
  needle: string;
  onNeedle: (v: string) => void;
  chosen: Set<string>;
  onToggle: (dn: string) => void;
}) {
  const folded = needle.trim().toLowerCase();
  const shown = folded === "" ? groups : groups.filter((g) => g.name.toLowerCase().includes(folded));
  // min-w-0: a fieldset is min-content wide by default, and the long
  // unbreakable DNs below widened it past the dialog's edge.
  return (
    <fieldset className="min-w-0 space-y-1.5">
      <legend className="mb-1.5 text-sm font-medium">
        Member of <span className="font-normal text-muted-foreground">(optional)</span>
      </legend>
      {groups.length > 8 ? (
        <Input
          aria-label="Find a group"
          placeholder="Find a group"
          value={needle}
          onChange={(e) => onNeedle(e.target.value)}
        />
      ) : null}
      <ul className="max-h-40 space-y-0.5 overflow-y-auto rounded-md border border-border p-1.5">
        {shown.map((g) => (
          <li key={g.dn}>
            <label className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-accent/50">
              <Checkbox checked={chosen.has(g.dn)} onCheckedChange={() => onToggle(g.dn)} aria-label={`Member of ${g.name}`} />
              <span className="max-w-[45%] shrink-0 truncate">{safeText(g.name)}</span>
              <span className="ml-auto min-w-0 truncate font-dn text-xs text-muted-foreground" title={safeText(g.dn)}>
                {safeText(g.dn)}
              </span>
            </label>
          </li>
        ))}
        {shown.length === 0 ? <li className="px-1.5 py-1 text-sm text-muted-foreground">No group matches.</li> : null}
      </ul>
      {chosen.size > 0 ? (
        <p className="text-xs text-muted-foreground">
          {chosen.size} group{chosen.size === 1 ? "" : "s"}: each is a change of its own, staged after the new entry.
        </p>
      ) : null}
    </fieldset>
  );
}

/**
 * An initial password, set the way the Password dialog sets one: through the
 * directory's password modify operation, after the add, so the server hashes
 * it under its own policy. It is never part of the add's LDIF.
 */
function InitialPassword({
  enabled,
  onEnabled,
  password,
  onPassword,
  plaintext,
}: {
  enabled: boolean;
  onEnabled: (on: boolean) => void;
  password: string;
  onPassword: (v: string) => void;
  /** The session is not encrypted: say before staging what the server may do with that. */
  plaintext: boolean;
}) {
  const [generated, setGenerated] = useState("");
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm font-medium">
        <Checkbox checked={enabled} onCheckedChange={(v) => onEnabled(v === true)} />
        Set an initial password
      </label>
      {enabled ? (
        <div className="space-y-2 pl-6">
          <div className="flex gap-2">
            <Input
              type="password"
              autoComplete="new-password"
              aria-label="Initial password"
              value={password}
              onChange={(e) => {
                setGenerated("");
                onPassword(e.target.value);
              }}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                const value = generatePassword(clampLength(DEFAULT_LENGTH));
                setGenerated(value);
                onPassword(value);
              }}
            >
              <KeyRound />
              Generate
            </Button>
          </div>
          {generated !== "" && generated === password ? (
            <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 p-2">
              <code className="min-w-0 flex-1 select-all break-all font-mono text-sm">{generated}</code>
              <CopyButton text={generated} ariaLabel="Copy the generated password" />
            </div>
          ) : null}
          <p className="text-xs text-muted-foreground">
            Set by the directory after the entry is created, so it is hashed by the server&apos;s own
            policy. Copy it now: Alder keeps it only until the changeset is applied.
          </p>
          {plaintext ? (
            <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-tint-foreground">
              This session is not encrypted. Many servers, 389 DS among them, refuse a password
              change over plaintext (Confidentiality Required, code 13); connect with LDAPS or
              StartTLS to set one. The password is staged last, so a refusal leaves the new entry
              and its groups in place.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function defaults(t: EntryTemplate | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of t?.fields ?? []) out[f.name] = f.default ?? "";
  return out;
}

function keep(prev: Record<string, string>, t: EntryTemplate): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of t.fields) {
    const v = prev[f.name];
    if (v) out[f.name] = v;
  }
  return out;
}

function nonEmpty(values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v.trim() !== "") out[k] = v;
  }
  return out;
}
