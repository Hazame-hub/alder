import { useMemo, useState, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { serverLabel, useReference } from "@/lib/reference";
import { bench } from "@/lib/snapshot-bench";
import { navigate } from "@/lib/navigate";
import {
  AlertTriangle,
  ChevronLeft,
  List as ListIcon,
  Loader2,
  Pencil,
  Plus,
  Search as SearchIcon,
  Table as TableIcon,
  Trash2,
} from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type { SchemaView } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui";
import { LdifBlock } from "@/components/ldif-block";
import { ChangeDialog } from "@/components/change-dialog";
import {
  attributeTypeRows,
  objectClassRows,
  SchemaTable,
} from "@/features/schema-table";
import { SchemaEditorDialog } from "@/features/schema-editor";
import type { SchemaEditorRequest } from "@/features/schema-editor";
import type { ChangeRequest, SchemaWrite } from "@/lib/api";
import { safeText } from "@/lib/display";
import { rowStep } from "@/components/entry-table";

type Section = "objectClasses" | "attributeTypes" | "syntaxes" | "matchingRules";

/**
 * SchemaBrowser is the reason someone reaches for Alder over ldapsearch.
 *
 * Everything cross-links: a class lists its attributes and each is a link; an
 * attribute lists the classes that require or permit it and each is a link. The
 * search runs over names, OIDs and descriptions at once, because "which
 * attribute holds a phone number" is the question people actually have.
 */
export function SchemaBrowser({ initialQuery }: { initialQuery?: string } = {}) {
  // Opening the browser already looking for something is how a refusal points
  // at the definition it was about: "the schema defines no attribute of that
  // name" is a sentence, and the attribute is where to read next.
  const [section, setSection] = useState<Section>(initialQuery ? "attributeTypes" : "objectClasses");
  const [query, setQuery] = useState(initialQuery ?? "");
  const [selected, setSelected] = useState<string | null>(null);
  /*
   * Two shapes for two questions.
   *
   * The list beside a detail pane answers "what does this definition say",
   * which is what you want having followed a cross-link. The table answers
   * "what does this directory define, where did it come from, and which of it
   * is mine" — and a thousand attribute types in a two-hundred-pixel column
   * cannot answer that at all.
   */
  const [asTable, setAsTable] = useState(false);
  const queryClient = useQueryClient();

  // Editing runs in two steps on purpose: the form builds a change, and the
  // ordinary confirmation dialog applies it. Holding both here is what lets the
  // second one be the same dialog every other write in the application uses.
  const [editing, setEditing] = useState<SchemaEditorRequest | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [pending, setPending] = useState<{
    change: ChangeRequest;
    title: string;
    destructive: boolean;
  } | null>(null);

  const schema = useQuery({
    queryKey: ["schema"],
    queryFn: async () => unwrap(await api.GET("/schema")),
  });

  const session = useQuery({
    queryKey: ["session"],
    queryFn: async () => unwrap(await api.GET("/session")),
  });
  const write: SchemaWrite | undefined = session.data?.capabilities?.schemaWrite;
  const canEdit =
    session.data?.readOnly !== true && write !== undefined && write.style !== "none";

  // A fresh key on every open, so the form never opens showing the previous
  // definition's fields.
  const openEditor = (req: SchemaEditorRequest) => {
    setEditorKey((k) => k + 1);
    setEditing(req);
  };

  if (schema.isPending) {
    return (
      <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Reading the schema…
      </div>
    );
  }
  if (schema.isError) {
    return (
      <p className="p-6 text-sm text-destructive">
        The schema could not be read. {(schema.error as Error).message}
      </p>
    );
  }

  const data = schema.data;

  // The table covers the two sections a definition can be written in; syntaxes
  // and matching rules are read-only lists with nothing to sort by.
  const tabular = section === "objectClasses" || section === "attributeTypes";

  const matches = (...fields: (string | undefined)[]) => {
    const q = query.trim().toLowerCase();
    return q === "" || fields.some((f) => (f ?? "").toLowerCase().includes(q));
  };

  if (asTable && tabular) {
    const rows =
      section === "objectClasses"
        ? objectClassRows(
            (data.objectClasses ?? []).filter((c) =>
              matches(c.name, c.oid, c.desc, ...(c.names ?? [])),
            ),
          )
        : attributeTypeRows(
            (data.attributeTypes ?? []).filter((a) =>
              matches(a.name, a.oid, a.desc, ...(a.names ?? [])),
            ),
          );

    return (
      <div className="flex h-full min-h-0 flex-col">
        <SchemaHeader
          section={section}
          onSection={setSection}
          query={query}
          onQuery={setQuery}
          asTable={asTable}
          onAsTable={setAsTable}
          tabular={tabular}
        />
        <div
          id={schemaListId}
          role="tabpanel"
          aria-label={sectionLabels[section]}
          className="min-h-0 flex-1 overflow-hidden"
        >
          <SchemaTable
            rows={rows}
            extraLabel={section === "objectClasses" ? "Superiors" : "Notes"}
            canEdit={canEdit}
            editableReason={
              write && write.style === "none" ? write.unavailable : undefined
            }
            onOpen={(id) => {
              // Opening a definition drops back to the reading shape, which is
              // where the cross-links and the full definition live.
              setSelected(id);
              setAsTable(false);
            }}
            onEdit={(id) => {
              setSelected(id);
              setAsTable(false);
              openEditor({
                kind: section === "objectClasses" ? "objectClass" : "attributeType",
                op: "replace",
                oid: id,
              });
            }}
            onDelete={(id) => {
              setSelected(id);
              setAsTable(false);
              openEditor({
                kind: section === "objectClasses" ? "objectClass" : "attributeType",
                op: "delete",
                oid: id,
              });
            }}
            onCreate={() =>
              openEditor({
                kind: section === "objectClasses" ? "objectClass" : "attributeType",
                op: "add",
              })
            }
          />
        </div>

        {write ? (
          <SchemaEditorDialog
            key={editorKey}
            request={editing}
            write={write}
            open={editing !== null}
            onOpenChange={(o) => {
              if (!o) setEditing(null);
            }}
            onBuilt={(change, title, destructive) =>
              setPending({ change, title, destructive })
            }
          />
        ) : null}

        <ChangeDialog
          change={pending?.change ?? null}
          open={pending !== null}
          onOpenChange={(o) => {
            if (!o) setPending(null);
          }}
          title={pending?.title}
          destructive={pending?.destructive}
          onApplied={() => {
            void queryClient.invalidateQueries({ queryKey: ["schema"] });
            void queryClient.invalidateQueries({ queryKey: ["objectclass"] });
            void queryClient.invalidateQueries({ queryKey: ["attributetype"] });
            void queryClient.invalidateQueries({ queryKey: ["entry"] });
            setPending(null);
          }}
        />
      </div>
    );
  }

  // Below md the list and the detail take turns rather than sharing the
  // width: a fixed 320 pixel list left a phone's detail pane about 70 pixels,
  // and the counts on the overview were drawn on top of each other.
  return (
    <div className="flex h-full min-h-0">
      <div
        className={cn(
          "w-full shrink-0 flex-col border-border md:flex md:w-64 md:border-r lg:w-80",
          selected ? "hidden" : "flex",
        )}
      >
        <div className="space-y-2 border-b border-border p-3">
          <Tabs value={section} onValueChange={(v) => setSection(v as Section)}>
            <TabsList className="grid w-full grid-cols-4">
              <TabsTrigger value="objectClasses" title="Object classes" aria-controls={schemaListId}>
                Classes
              </TabsTrigger>
              <TabsTrigger value="attributeTypes" title="Attribute types" aria-controls={schemaListId}>
                Attrs
              </TabsTrigger>
              <TabsTrigger value="syntaxes" title="LDAP syntaxes" aria-controls={schemaListId}>
                Syntax
              </TabsTrigger>
              <TabsTrigger value="matchingRules" title="Matching rules" aria-controls={schemaListId}>
                Rules
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              aria-label="Filter the definitions"
              placeholder="name, OID or description"
              className="pl-8"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {tabular ? (
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => setAsTable(true)}
            >
              <TableIcon />
              Show as a table
            </Button>
          ) : null}
          {canEdit && (section === "objectClasses" || section === "attributeTypes") ? (
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() =>
                openEditor({
                  kind: section === "objectClasses" ? "objectClass" : "attributeType",
                  op: "add",
                })
              }
            >
              <Plus />
              New {section === "objectClasses" ? "object class" : "attribute type"}
            </Button>
          ) : null}
          {write && write.style === "none" && write.unavailable ? (
            <p className="text-xs text-muted-foreground">{write.unavailable}</p>
          ) : null}
          {/* Here as in the table's toolbar: which layout is showing should
              not decide whether the reference can be compared. */}
          <CompareWithReference className="w-full" />
        </div>
        <SchemaList
          schema={data}
          section={section}
          query={query}
          selected={selected}
          onSelect={setSelected}
        />
      </div>

      <div className={cn("min-w-0 flex-1 overflow-y-auto", selected ? "block" : "hidden md:block")}>
        {selected ? (
          <div className="border-b border-border px-3 py-1.5 md:hidden">
            <Button variant="ghost" size="sm" onClick={() => setSelected(null)}>
              <ChevronLeft />
              Back to the list
            </Button>
          </div>
        ) : null}
        {selected ? (
          section === "attributeTypes" ? (
              <AttributeTypeDetailPane
              name={selected}
              onNavigate={setSelected}
              onSection={setSection}
              canEdit={canEdit}
              onEdit={openEditor}
            />
          ) : section === "objectClasses" ? (
            <ObjectClassDetailPane
              name={selected}
              onNavigate={setSelected}
              onSection={setSection}
              canEdit={canEdit}
              onEdit={openEditor}
            />
          ) : (
            <SimpleDetail schema={data} section={section} id={selected} />
          )
        ) : (
          <SchemaOverview schema={data} />
        )}
      </div>

      {write ? (
        <SchemaEditorDialog
          key={editorKey}
          request={editing}
          write={write}
          open={editing !== null}
          onOpenChange={(o) => {
            if (!o) setEditing(null);
          }}
          onBuilt={(change, title, destructive) =>
            setPending({ change, title, destructive })
          }
        />
      ) : null}

      <ChangeDialog
        change={pending?.change ?? null}
        open={pending !== null}
        onOpenChange={(o) => {
          if (!o) setPending(null);
        }}
        title={pending?.title}
        destructive={pending?.destructive}
        onApplied={() => {
          // A schema change invalidates more than the schema view: the entry
          // editor decides what an entry may hold from the same schema, so a
          // stale copy would offer an attribute the directory then refuses.
          void queryClient.invalidateQueries({ queryKey: ["schema"] });
          void queryClient.invalidateQueries({ queryKey: ["objectclass"] });
          void queryClient.invalidateQueries({ queryKey: ["attributetype"] });
          void queryClient.invalidateQueries({ queryKey: ["entry"] });
          setPending(null);
          setSelected(null);
        }}
      />
    </div>
  );
}

/**
 * The section tabs, the filter and the shape toggle, shared by both shapes.
 *
 * It exists so switching to the table does not lose the filter or the section,
 * which is the whole reason a toggle is worth having rather than two pages.
 */
function SchemaHeader({
  section,
  onSection,
  query,
  onQuery,
  asTable,
  onAsTable,
  tabular,
}: {
  section: Section;
  onSection: (s: Section) => void;
  query: string;
  onQuery: (q: string) => void;
  asTable: boolean;
  onAsTable: (v: boolean) => void;
  tabular: boolean;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-2">
      <Tabs value={section} onValueChange={(v) => onSection(v as Section)}>
        <TabsList>
          {/* The table below is the panel these control, as the list is in
              list mode. */}
          <TabsTrigger value="objectClasses" aria-controls={schemaListId}>Object classes</TabsTrigger>
          <TabsTrigger value="attributeTypes" aria-controls={schemaListId}>Attribute types</TabsTrigger>
          <TabsTrigger value="syntaxes" aria-controls={schemaListId}>Syntaxes</TabsTrigger>
          <TabsTrigger value="matchingRules" aria-controls={schemaListId}>Matching rules</TabsTrigger>
        </TabsList>
      </Tabs>

      <div className="relative min-w-48 flex-1">
        <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          aria-label="Filter the definitions"
          placeholder="name, OID or description"
          className="pl-8"
          onChange={(e) => onQuery(e.target.value)}
        />
      </div>

      {tabular ? (
        <Button variant="outline" size="sm" onClick={() => onAsTable(!asTable)}>
          {asTable ? <ListIcon /> : <TableIcon />}
          {asTable ? "Show as a list" : "Show as a table"}
        </Button>
      ) : null}
      <CompareWithReference />
    </div>
  );
}

/**
 * The schema beside the reference server's (B6).
 *
 * Two schemas are compared definition by definition by the schema comparison
 * on the snapshots page, which already says what differs, what is only on
 * one side, and what would make this server match. So the way to the other
 * server's schema from here is that comparison, set up: this server now
 * against the reference now. It proposes changes only to this server.
 */
function CompareWithReference({ className }: { className?: string }) {
  const reference = useReference();
  if (!reference) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      className={className}
      title={`Compare this schema with ${serverLabel(reference)}`}
      onClick={() => {
        bench.setSide("source", "live");
        bench.setSide("target", "reference");
        navigate({ view: "snapshots", capture: "schema" });
      }}
    >
      Compare with the reference
    </Button>
  );
}

const schemaListId = "schema-definitions";

const sectionLabels: Record<Section, string> = {
  objectClasses: "Object classes",
  attributeTypes: "Attribute types",
  syntaxes: "LDAP syntaxes",
  matchingRules: "Matching rules",
};

function SchemaList({
  schema,
  section,
  query,
  selected,
  onSelect,
}: {
  schema: SchemaView;
  section: Section;
  query: string;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (...fields: (string | undefined)[]) =>
      q === "" || fields.some((f) => (f ?? "").toLowerCase().includes(q));

    switch (section) {
      case "objectClasses":
        return (schema.objectClasses ?? [])
          .filter((c) => match(c.name, c.oid, c.desc, ...(c.names ?? [])))
          .map((c) => ({
            id: c.name,
            label: c.name,
            hint: c.desc ?? c.oid,
            tag: c.kind,
          }));
      case "attributeTypes":
        return (schema.attributeTypes ?? [])
          .filter((a) => match(a.name, a.oid, a.desc, ...(a.names ?? [])))
          .map((a) => ({
            id: a.name,
            label: a.name,
            hint: a.desc ?? a.syntaxLabel ?? a.oid,
            tag: a.singleValue ? "single" : undefined,
          }));
      case "syntaxes":
        return (schema.syntaxes ?? [])
          .filter((s) => match(s.oid, s.desc))
          .map((s) => ({
            id: s.oid,
            label: s.desc ?? s.oid,
            hint: s.oid,
            tag: s.usedByCount ? `${s.usedByCount} attrs` : undefined,
          }));
      case "matchingRules":
        return (schema.matchingRules ?? [])
          .filter((r) => match(r.name, r.oid, r.desc))
          .map((r) => ({ id: r.name, label: r.name, hint: r.desc ?? r.oid, tag: undefined }));
    }
  }, [schema, section, query]);

  // One tab stop for the whole list, as in the search table: Tab reaches the
  // selected definition (or the last one focused, or the first), and the
  // arrow keys, Home and End move between them. With every definition a tab
  // stop, Tab had 1,384 attribute types to walk before the details pane.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const tabId = items.some((i) => i.id === focusedId)
    ? focusedId
    : items.some((i) => i.id === selected)
      ? selected
      : (items[0]?.id ?? null);
  const moveBetween = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = Number((e.target as HTMLElement).dataset.defIndex ?? -1);
    const to = rowStep(e.key, from, items.length);
    if (to === null) return;
    e.preventDefault();
    const el = e.currentTarget.querySelector<HTMLElement>(`[data-def-index="${to}"]`);
    el?.focus();
    el?.scrollIntoView({ block: "nearest" });
  };

  return (
    // The panel the four tabs above control. Tabs without a TabsContent
    // pointed aria-controls at panels that were never rendered.
    <div id={schemaListId} role="tabpanel" aria-label={sectionLabels[section]} className="min-h-0 flex-1 overflow-y-auto" onKeyDown={moveBetween}>
      <p className="px-3 py-1.5 text-xs text-muted-foreground">
        {items.length} {items.length === 1 ? "definition" : "definitions"}
        {items.length > 1 ? ". Tab reaches one; the arrow keys move between them." : ""}
      </p>
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          data-def-index={index}
          tabIndex={item.id === tabId ? 0 : -1}
          onFocus={() => setFocusedId(item.id)}
          onClick={() => onSelect(item.id)}
          aria-current={selected === item.id ? "true" : undefined}
          className={cn(
            "block w-full border-l-2 px-3 py-1.5 text-left transition-colors",
            selected === item.id
              ? "border-l-primary bg-primary/8"
              : "border-l-transparent hover:bg-accent/60",
          )}
        >
          <div className="flex items-baseline gap-2">
            <span className="truncate font-dn">{safeText(item.label)}</span>
            {item.tag ? (
              <Badge variant="outline" className="shrink-0">
                {item.tag}
              </Badge>
            ) : null}
          </div>
          {item.hint ? (
            <p className="truncate text-xs text-muted-foreground">{item.hint}</p>
          ) : null}
        </button>
      ))}
    </div>
  );
}

function SchemaOverview({ schema }: { schema: SchemaView }) {
  const c = schema.counts;
  const stats: [string, number | undefined][] = [
    ["Object classes", c.objectClasses],
    ["Attribute types", c.attributeTypes],
    ["Syntaxes", c.syntaxes],
    ["Matching rules", c.matchingRules],
    ["Matching rule uses", c.matchingRuleUses],
    ["Content rules", c.ditContentRules],
    ["Name forms", c.nameForms],
  ];
  return (
      <div className="screen-shell p-6">
        <h2 className="text-2xl font-semibold tracking-tight">Schema</h2>
      <p className="mt-1 font-dn text-sm text-muted-foreground">
        read from {safeText(schema.subschemaDn)}
      </p>

      <dl className="mt-5 grid max-w-2xl grid-cols-2 gap-3 sm:grid-cols-3">
        {stats.map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border p-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-2xl font-semibold tabular-nums">{value ?? 0}</dd>
          </div>
        ))}
      </dl>

      {schema.errors?.length ? (
        <div className="mt-6 max-w-3xl rounded-lg border border-warning/40 bg-warning/10 p-4">
          <div className="flex items-center gap-1.5 font-medium text-warning-tint-foreground">
            <AlertTriangle className="size-4" />
            {schema.errors.length} definition
            {schema.errors.length === 1 ? "" : "s"} could not be parsed
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            The rest of the schema loaded. These are shown rather than hidden,
            because a browser that silently omits what it could not read is
            lying about the directory.
          </p>
          <ul className="mt-3 space-y-2">
            {schema.errors.slice(0, 20).map((e, i) => (
              <li key={i} className="rounded border border-border bg-card p-2">
                <p className="text-xs text-muted-foreground">{safeText(e.message)}</p>
                <code className="mt-1 block break-all font-mono text-[11px]">
                  {safeText(e.definition)}
                </code>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="mt-6 max-w-2xl text-sm text-muted-foreground">
          Every definition the server published parsed cleanly.
        </p>
      )}

      <p className="mt-6 max-w-2xl text-sm text-muted-foreground">
        Pick a definition on the left. Everything cross-links: a class lists the
        attributes it requires and permits, and each attribute lists the classes
        that use it.
      </p>
    </div>
  );
}

function ObjectClassDetailPane({
  name,
  onNavigate,
  onSection,
  canEdit,
  onEdit,
}: {
  name: string;
  onNavigate: (id: string) => void;
  onSection: (s: Section) => void;
  canEdit: boolean;
  onEdit: (req: SchemaEditorRequest) => void;
}) {
  const detail = useQuery({
    queryKey: ["objectclass", name],
    queryFn: async () =>
      unwrap(
        await api.GET("/schema/objectclasses/{name}", {
          params: { path: { name } },
        }),
      ),
  });

  if (detail.isPending) return <Pending />;
  if (detail.isError) return <NotFound name={name} />;

  const d = detail.data;
  const s = d.summary;

  const goToAttr = (attr: string) => {
    onSection("attributeTypes");
    onNavigate(attr);
  };

  return (
    <div className="space-y-5 p-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-dn text-lg font-semibold">{safeText(s.name)}</h2>
          <Badge variant={s.kind === "AUXILIARY" ? "warning" : "secondary"}>
            {s.kind}
          </Badge>
          {s.obsolete ? <Badge variant="destructive">obsolete</Badge> : null}
        </div>
        {s.desc ? <p className="mt-1 text-sm">{safeText(s.desc)}</p> : null}
        <p className="mt-1 font-dn text-xs text-muted-foreground">{s.oid}</p>
        {(s.names ?? []).length > 1 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            also known as {(s.names ?? []).slice(1).join(", ")}
          </p>
        ) : null}
        {canEdit ? (
          <div className="mt-3 flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                onEdit({
                  kind: "objectClass",
                  op: "replace",
                  edit: d.edit,
                  oid: s.oid,
                  raw: d.raw,
                })
              }
            >
              <Pencil />
              Edit
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="text-destructive"
              onClick={() =>
                onEdit({ kind: "objectClass", op: "delete", oid: s.oid, raw: d.raw })
              }
            >
              <Trash2 />
              Remove
            </Button>
          </div>
        ) : null}
      </header>

      {d.superiorChain?.length ? (
        <Section title="Inherits from">
          <div className="flex flex-wrap items-center gap-1">
            {d.superiorChain.map((sup, i) => (
              <span key={sup} className="flex items-center gap-1">
                {i > 0 ? <span className="text-muted-foreground">→</span> : null}
                <LinkChip label={sup} onClick={() => onNavigate(sup)} />
              </span>
            ))}
          </div>
        </Section>
      ) : null}

      <Section title="Requires (MUST)">
        <ChipList names={d.must ?? []} onClick={goToAttr} empty="nothing of its own" />
        {d.inheritedMust?.length ? (
          <>
            <p className="mb-1 mt-3 text-xs text-muted-foreground">
              inherited from its superiors
            </p>
            <ChipList names={d.inheritedMust} onClick={goToAttr} muted />
          </>
        ) : null}
      </Section>

      <Section title="Permits (MAY)">
        <ChipList names={d.may ?? []} onClick={goToAttr} empty="nothing of its own" />
        {d.inheritedMay?.length ? (
          <>
            <p className="mb-1 mt-3 text-xs text-muted-foreground">
              inherited from its superiors
            </p>
            <ChipList names={d.inheritedMay} onClick={goToAttr} muted />
          </>
        ) : null}
      </Section>

      {d.subclasses?.length ? (
        <Section title="Direct subclasses">
          <ChipList names={d.subclasses} onClick={onNavigate} />
        </Section>
      ) : null}

      <Section title="As the server published it">
        <LdifBlock text={d.raw ?? ""} />
      </Section>
    </div>
  );
}

function AttributeTypeDetailPane({
  name,
  onNavigate,
  onSection,
  canEdit,
  onEdit,
}: {
  name: string;
  onNavigate: (id: string) => void;
  onSection: (s: Section) => void;
  canEdit: boolean;
  onEdit: (req: SchemaEditorRequest) => void;
}) {
  const detail = useQuery({
    queryKey: ["attributetype", name],
    queryFn: async () =>
      unwrap(
        await api.GET("/schema/attributetypes/{name}", {
          params: { path: { name } },
        }),
      ),
  });

  if (detail.isPending) return <Pending />;
  if (detail.isError) return <NotFound name={name} />;

  const d = detail.data;
  const s = d.summary;

  const goToClass = (cls: string) => {
    onSection("objectClasses");
    onNavigate(cls);
  };

  return (
    <div className="space-y-5 p-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-dn text-lg font-semibold">{safeText(s.name)}</h2>
          {s.singleValue ? <Badge variant="secondary">single-valued</Badge> : null}
          {s.operational ? <Badge variant="outline">operational</Badge> : null}
          {d.kind?.readOnly ? <Badge variant="outline">read-only</Badge> : null}
          {d.kind?.sensitive ? <Badge variant="destructive">secret</Badge> : null}
          {s.obsolete ? <Badge variant="destructive">obsolete</Badge> : null}
        </div>
        {s.desc ? <p className="mt-1 text-sm">{safeText(s.desc)}</p> : null}
        <p className="mt-1 font-dn text-xs text-muted-foreground">{s.oid}</p>
        {canEdit ? (
          <div className="mt-3 flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                onEdit({
                  kind: "attributeType",
                  op: "replace",
                  edit: d.edit,
                  oid: s.oid,
                  raw: d.raw,
                })
              }
            >
              <Pencil />
              Edit
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="text-destructive"
              onClick={() =>
                onEdit({ kind: "attributeType", op: "delete", oid: s.oid, raw: d.raw })
              }
            >
              <Trash2 />
              Remove
            </Button>
          </div>
        ) : null}
      </header>

      <Section title="Syntax and matching">
        <dl className="grid max-w-xl grid-cols-[9rem_1fr] gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">Syntax</dt>
          <dd className="font-dn">
            {s.syntaxLabel ?? "—"}{" "}
            {s.syntax ? (
              <span className="text-muted-foreground">({s.syntax})</span>
            ) : null}
          </dd>
          <dt className="text-muted-foreground">Editor shows</dt>
          <dd className="font-dn">{d.kind?.kind ?? "string"}</dd>
          <dt className="text-muted-foreground">Equality</dt>
          <dd className="font-dn">{s.equality || "—"}</dd>
          {d.kind?.maxLength ? (
            <>
              <dt className="text-muted-foreground">Advisory length</dt>
              <dd className="font-dn">{d.kind.maxLength}</dd>
            </>
          ) : null}
        </dl>
      </Section>

      {d.superiorChain?.length ? (
        <Section title="Derived from">
          <div className="flex flex-wrap items-center gap-1">
            {d.superiorChain.map((sup, i) => (
              <span key={sup} className="flex items-center gap-1">
                {i > 0 ? <span className="text-muted-foreground">→</span> : null}
                <LinkChip label={sup} onClick={() => onNavigate(sup)} />
              </span>
            ))}
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">
            Where this attribute declares no syntax or matching rule of its own,
            it inherits the nearest ancestor's.
          </p>
        </Section>
      ) : null}

      <Section title="Required by">
        <ChipList names={d.requiredBy ?? []} onClick={goToClass} empty="no object class" />
      </Section>

      <Section title="Permitted in">
        <ChipList names={d.optionalIn ?? []} onClick={goToClass} empty="no object class" />
      </Section>

      <Section title="As the server published it">
        <LdifBlock text={d.raw ?? ""} />
      </Section>
    </div>
  );
}

function SimpleDetail({
  schema,
  section,
  id,
}: {
  schema: SchemaView;
  section: Section;
  id: string;
}) {
  if (section === "syntaxes") {
    const syntax = (schema.syntaxes ?? []).find((s) => s.oid === id);
    if (!syntax) return <NotFound name={id} />;
    const users = (schema.attributeTypes ?? []).filter((a) => a.syntax === syntax.oid);
    return (
      <div className="space-y-5 p-6">
        <header>
          <h2 className="text-lg font-semibold">{syntax.desc ?? syntax.oid}</h2>
          <p className="mt-1 font-dn text-xs text-muted-foreground">{syntax.oid}</p>
          {syntax.kind ? (
            <Badge variant="secondary" className="mt-2">
              editor shows: {syntax.kind}
            </Badge>
          ) : null}
        </header>
        <Section title={`Used by ${users.length} attribute types`}>
          <div className="flex flex-wrap gap-1">
            {users.map((a) => (
              <Badge key={a.oid} variant="outline" className="font-mono">
                {a.name}
              </Badge>
            ))}
          </div>
        </Section>
      </div>
    );
  }

  const rule = (schema.matchingRules ?? []).find((r) => r.name === id);
  if (!rule) return <NotFound name={id} />;
  return (
    <div className="space-y-5 p-6">
      <header>
        <h2 className="font-dn text-lg font-semibold">{safeText(rule.name)}</h2>
        {rule.desc ? <p className="mt-1 text-sm">{safeText(rule.desc)}</p> : null}
        <p className="mt-1 font-dn text-xs text-muted-foreground">{rule.oid}</p>
      </header>
      <Section title="Asserts values of syntax">
        <p className="font-dn text-sm">{rule.syntax || "—"}</p>
      </Section>
    </div>
  );
}

/* --- small pieces --------------------------------------------------------- */

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

function ChipList({
  names,
  onClick,
  empty,
  muted,
}: {
  names: string[];
  onClick: (name: string) => void;
  empty?: string;
  muted?: boolean;
}) {
  if (names.length === 0) {
    return <p className="text-sm italic text-muted-foreground">{empty ?? "none"}</p>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {names.map((n) => (
        <LinkChip key={n} label={n} onClick={() => onClick(n)} muted={muted} />
      ))}
    </div>
  );
}

function LinkChip({
  label,
  onClick,
  muted,
}: {
  label: string;
  onClick: () => void;
  muted?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-md border px-2 py-0.5 font-mono text-xs transition-colors",
        muted
          ? "border-border text-muted-foreground hover:bg-accent"
          : "border-primary/30 bg-primary/8 text-primary hover:bg-primary/15",
      )}
    >
      {label}
    </button>
  );
}

function Pending() {
  return (
    <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" />
      Loading…
    </div>
  );
}

function NotFound({ name }: { name: string }) {
  return (
    <p className="p-6 text-sm text-muted-foreground">
      This schema has no definition named <span className="font-dn">{safeText(name)}</span>.
    </p>
  );
}
