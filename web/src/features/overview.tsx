import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Activity,
  Check,
  GitCompareArrows,
  Hash,
  Lock,
  Minus,
  ServerCog,
  ShieldAlert,
  ShieldCheck,
  Loader2,
} from "lucide-react";
import { api, unwrap } from "@/lib/api";
import type { ApiFailure, CountResult, SessionInfo } from "@/lib/api";
import type { AppView } from "@/lib/route";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { LdapValue } from "@/components/ldap-value";
import { ErrorNote } from "@/components/change-dialog";
import { safeText } from "@/lib/display";
import { ReplicationCard } from "@/features/replication";

/**
 * What this session is connected to, and what it can do there.
 *
 * Everything on this page is something the server said. The connection details
 * and every capability come from the RootDSE read at connect time, which has
 * already happened — so the page costs nothing to open.
 *
 * Two things it deliberately does not do. It does not count entries on load:
 * counting a naming context is a search, and on a real suffix an expensive one,
 * so it is a button per context and the answer says "at least" when it stopped
 * early. And it invents nothing — a server that publishes no monitoring entry
 * gets no monitoring section, rather than a row of dashes implying something
 * failed.
 */

export function OverviewPanel({
  info,
  onBrowse,
  onView,
  onCompareConfig,
}: {
  info: SessionInfo;
  onBrowse: (dn: string) => void;
  onView: (v: AppView) => void;
  /** Go to the configuration comparison, which is what "the configuration
   * drifted" actually needs; the DN above only opens the raw entry. */
  onCompareConfig: () => void;
}) {
  const caps = info.capabilities;
  const contexts = caps?.namingContexts ?? [];

  return (
    <div className="overview-screen mx-auto max-w-6xl space-y-6 px-6 py-8">
      <header className="overview-hero flex flex-wrap items-end justify-between gap-6">
        <div className="space-y-2">
          <p className="screen-kicker">Workspace overview</p>
          <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
            {info.host}:{info.port}
          </h2>
          <p className="text-sm text-muted-foreground">
            {info.vendorName ? (
              <>
                {info.vendorName}
                {info.vendorVersion ? ` · ${info.vendorVersion}` : ""}
              </>
            ) : (
              "The server does not publish a vendor name."
            )}
          </p>
        </div>
        {/*
          No status light here.

          A green dot beside "live directory session" is a claim, and this one
          was hard-coded: it stayed green while the directory was unreachable
          and the header two inches away said so. That is the exact fault the
          health badge was built to remove in 1.29 -- a session object in
          Alder's own memory answering for a directory that had stopped
          answering -- and a decorative version of it is worse, because it
          does not even read the session.

          The header carries the real one, and says nothing while there is
          nothing wrong, which is the only honest way to render "fine".
        */}
        <div className="hidden text-right text-xs text-muted-foreground sm:block">
          {info.readOnly ? "read-only session" : "read and write session"}
        </div>
      </header>

      {/*
        Headings over a long page, so the cards read as two groups rather
        than one run of six. They are labels, not claims: everything under
        them still comes from the RootDSE read at connect time.
      */}
      <SectionHeading>This session</SectionHeading>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Connection" icon={ServerCog}>
          <Row label="Transport">
            <span className="font-dn">{info.tls ?? "unknown"}</span>
          </Row>
          <Row label={info.tls === "plaintext" ? "Encryption" : "Certificate"}>
            {info.tls === "plaintext" ? (
              <span className="flex items-center gap-1.5 text-destructive">
                <ShieldAlert className="size-3.5" />
                none: the password and every entry cross the network in the clear
              </span>
            ) : info.verified === false ? (
              <span className="flex items-center gap-1.5 text-warning-tint-foreground">
                <ShieldAlert className="size-3.5" />
                not verified for this session
              </span>
            ) : (
              <span className="flex items-center gap-1.5">
                <ShieldCheck className="size-3.5" />
                verified
              </span>
            )}
          </Row>
          <Row label="Bound as">
            <span className="font-dn">{safeText(info.bindDn || "anonymous")}</span>
          </Row>
          {info.readOnly ? (
            <Row label="This instance">
              <span className="flex items-center gap-1.5">
                <Lock className="size-3.5" />
                started read-only; every write is refused here
              </span>
            </Row>
          ) : null}
        </Card>

        <Card title="What this session can do" icon={Check}>
          <Flag on={caps?.paging === true} label="Paged results">
            Without it a large search cannot be walked, and results are whatever
            the server's own size limit allowed.
          </Flag>
          <Flag on={caps?.passwordModify === true} label="Password modify (RFC 3062)">
            Where it is offered, a password is set by asking the server rather
            than by writing a hash, so the server chooses the scheme.
          </Flag>
          <Flag on={caps?.serverSort === true} label="Server-side sort" />
          <Flag on={caps?.whoAmI === true} label="Who am I (RFC 4532)" />
        </Card>

        <Card title="Schema" icon={Hash}>
          <Row label="Published at">
            <button
              type="button"
              className="font-dn hover:underline"
              onClick={() => onBrowse(caps?.subschemaSubentry ?? "")}
              disabled={!caps?.subschemaSubentry}
            >
              {safeText(caps?.subschemaSubentry || "not published")}
            </button>
          </Row>
          <Row label="Editable">
            <SchemaWritability info={info} onView={onView} />
          </Row>
        </Card>

        <Card title="Configuration" icon={ServerCog}>
          {caps?.config?.dn ? (
            <>
              <Row label="Tree">
                <button
                  type="button"
                  className="font-dn hover:underline"
                  onClick={() => onBrowse(caps.config?.dn as string)}
                >
                  {safeText(caps.config.dn)}
                </button>
              </Row>
              <Row label="Readable">
                {caps.config.readable ? (
                  <span>
                    yes
                    {caps.config.separateBind ? (
                      <>
                        , as{" "}
                        <span className="font-dn">{safeText(caps.config.boundAs)}</span>
                      </>
                    ) : null}
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    {caps.config.reason ||
                      "not with this identity — a configuration account is usually separate"}
                  </span>
                )}
              </Row>
              {caps.config.readable ? (
                // A term and description like the rows above, since the card
                // is a <dl>; the term is for a screen reader only.
                <div className="pt-2">
                  <dt className="sr-only">Drift</dt>
                  <dd>
                    <Button size="sm" variant="outline" onClick={onCompareConfig}>
                      <GitCompareArrows />
                      Compare the configuration
                    </Button>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Capture it, or compare it with a capture you kept, to see what has drifted and
                      put it back.
                    </p>
                  </dd>
                </div>
              ) : null}
            </>
          ) : (
            <div>
              <dt className="sr-only">Tree</dt>
              <dd className="text-sm text-muted-foreground">
                This server announces no configuration tree, and none was found at
                the conventional location.
              </dd>
            </div>
          )}
        </Card>
      </div>

      <SectionHeading>The directory itself</SectionHeading>

      <NamingContexts contexts={contexts} onBrowse={onBrowse} />

      <ReplicationCard />

      {caps?.monitor?.readable && caps.monitor.dn ? (
        <MonitorCard dn={caps.monitor.dn} onBrowse={onBrowse} />
      ) : null}
    </div>
  );
}

function SchemaWritability({
  info,
  onView,
}: {
  info: SessionInfo;
  onView: (v: AppView) => void;
}) {
  const write = info.capabilities?.schemaWrite;
  if (!write || write.style === "none") {
    return (
      <span className="text-muted-foreground">
        {write?.unavailable ?? "no writable location was found"}
      </span>
    );
  }
  const targets = write.targets ?? [];
  return (
    <span>
      yes —{" "}
      <button type="button" className="hover:underline" onClick={() => onView("schema")}>
        {targets.length === 1
          ? "one location"
          : `${targets.length} locations, and which one a definition joins matters`}
      </button>
    </span>
  );
}

/**
 * The suffixes this directory holds, and how big they are if you ask.
 *
 * Counting is a button rather than something this page does on load. A count is
 * a subtree search; on a directory with a hundred thousand people, doing three
 * of them because somebody opened a landing page is exactly the kind of thing
 * an admin tool should not do behind your back.
 */
function NamingContexts({
  contexts,
  onBrowse,
}: {
  contexts: string[];
  onBrowse: (dn: string) => void;
}) {
  return (
    <section className="rounded-lg border border-border">
      <header className="border-b border-border px-4 py-2 text-sm font-medium">
        Naming contexts
      </header>
      {contexts.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          The server publishes no naming contexts, so there is nothing to browse.
          That usually means the bound identity may not see them.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {contexts.map((dn) => (
            <ContextRow key={dn} dn={dn} onBrowse={onBrowse} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ContextRow({ dn, onBrowse }: { dn: string; onBrowse: (dn: string) => void }) {
  const count = useMutation<CountResult, ApiFailure>({
    mutationFn: async () =>
      unwrap(await api.GET("/count", { params: { query: { dn } } })),
  });

  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-2.5">
      <button
        type="button"
        className="min-w-0 flex-1 truncate text-left font-dn text-sm hover:underline"
        title={safeText(dn)}
        onClick={() => onBrowse(dn)}
      >
        {safeText(dn)}
      </button>

      {count.data ? (
        <span className="text-sm tabular-nums">
          {count.data.truncated ? "at least " : ""}
          <span className="font-medium">{count.data.count.toLocaleString()}</span>{" "}
          entries
          {count.data.took ? (
            <span className="ml-1.5 text-xs text-muted-foreground">
              in {count.data.took}
            </span>
          ) : null}
        </span>
      ) : count.isError ? (
        <span className="text-sm text-destructive">{count.error.message}</span>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={count.isPending}
          onClick={() => count.mutate()}
        >
          {count.isPending ? <Loader2 className="animate-spin" /> : <Hash />}
          Count entries
        </Button>
      )}
    </li>
  );
}

/**
 * The server's own monitoring entry, shown only where there is one.
 *
 * What it holds is entirely the server's business — the attributes differ
 * completely between the two Alder targets — so this renders whatever is
 * published rather than looking for particular names. A curated list of
 * "interesting" counters would be a list of one server's counters.
 */
function MonitorCard({ dn, onBrowse }: { dn: string; onBrowse: (dn: string) => void }) {
  const [showAll, setShowAll] = useState(false);
  const entry = useQuery({
    queryKey: ["entry", dn],
    queryFn: async () => unwrap(await api.GET("/entry", { params: { query: { dn } } })),
  });

  const attrs = (entry.data?.attributes ?? []).filter(
    (a) => a.name.toLowerCase() !== "objectclass" && !a.withheld,
  );
  const shown = showAll ? attrs : attrs.slice(0, 12);

  return (
    <section className="rounded-lg border border-border">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <Activity className="size-4 text-muted-foreground" />
        <span className="text-sm font-medium">Server monitor</span>
        <button
          type="button"
          className="font-dn text-xs text-muted-foreground hover:underline"
          onClick={() => onBrowse(dn)}
        >
          {safeText(dn)}
        </button>
      </header>

      {entry.isPending ? (
        <p className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Reading it…
        </p>
      ) : entry.isError ? (
        <div className="p-4">
          <ErrorNote
            title="The monitoring entry could not be read"
            error={entry.error as ApiFailure}
          />
        </div>
      ) : (
        <>
          <dl className="grid gap-x-6 gap-y-1.5 px-4 py-3 text-sm sm:grid-cols-2">
            {shown.map((a) => (
              <MonitorField key={a.name} name={a.name} values={a.values} />
            ))}
          </dl>
          {attrs.length > shown.length ? (
            <div className="px-4 pb-3">
              <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>
                Show all {attrs.length}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * One attribute of the monitoring entry.
 *
 * The row wraps: a value that fits beside its name sits at the right of the
 * row, as counters always have; one that does not drops below the name and
 * wraps there, instead of squeezing the name away or running out of the card.
 * Expanded, the field takes the whole width of the card, so a long aci reads
 * as a paragraph rather than a narrow column.
 */
function MonitorField({
  name,
  values,
}: {
  name: string;
  values: Parameters<typeof LdapValue>[0]["values"];
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      className={cn(
        // min-w-0: a grid item's automatic minimum is its content, which for
        // an unbroken value is wider than the column.
        "flex min-w-0 flex-wrap items-baseline justify-between gap-x-3",
        expanded && "sm:col-span-2",
      )}
    >
      <dt className="max-w-full font-dn text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {safeText(name)}
      </dt>
      <dd className={cn("ml-auto min-w-0 max-w-full tabular-nums", expanded && "w-full")}>
        <LdapValue values={values} expanded={expanded} onExpandedChange={setExpanded} />
      </dd>
    </div>
  );
}

/**
 * A rule with a word on it, dividing the page into what this connection is
 * and what the server behind it holds.
 */
function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <span className="screen-kicker text-muted-foreground">{children}</span>
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

function Card({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon: typeof Check;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-lg border border-border">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Icon className="size-4 text-muted-foreground" />
        <span className="text-sm font-medium">{title}</span>
      </header>
      <dl className="space-y-1.5 px-4 py-3 text-sm">{children}</dl>
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3">
      <dt className="w-32 shrink-0 text-xs text-muted-foreground">{label}</dt>
      {/*
        Wrapping, not truncating. Several of these rows carry the sentence
        explaining why something is unavailable — "this session cannot read
        cn=config", "the schema lives in configuration" — and a reason cut off
        at the card edge is the same as no reason at all. A long DN wrapping is
        the lesser problem.
      */}
      <dd className="min-w-0 flex-1 break-words">{children}</dd>
    </div>
  );
}

function Flag({
  on,
  label,
  children,
}: {
  on: boolean;
  label: string;
  children?: React.ReactNode;
}) {
  return (
    // A term and its description, since it sits in the card's <dl>: a bare
    // div there is a list item the list does not know how to read.
    <div className="min-w-0">
      <dt className={cn("flex items-start gap-2", on ? "" : "text-muted-foreground")}>
        {on ? (
          <Check aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-primary" />
        ) : (
          <Minus aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" />
        )}
        <span className="min-w-0">{label}</span>
      </dt>
      <dd className="pl-[22px] text-xs text-muted-foreground">
        <span className="sr-only">{on ? "Available." : "Not available."} </span>
        {!on && children ? children : null}
      </dd>
    </div>
  );
}
