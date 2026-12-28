import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CircleHelp,
  ListChecks,
  Loader2,
  SearchCheck,
  Minus,
  ShieldAlert,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeOutcome, ChangeRequest, ChangesetResult, Plan } from "@/lib/api";
import { changeset, useChangeset, useChangesetOrigin } from "@/lib/changeset";
import { changesFromPlan } from "@/lib/plan";
import { focusAfterMove, focusAfterRemove, type FocusTarget } from "@/lib/changeset-focus";
import {
  appliedIds,
  heldBy,
  resolve,
  sentIds,
  unknownId,
  type Resolution,
} from "@/lib/changeset-outcome";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { LdifBlock } from "@/components/ldif-block";
import { AppliesTo } from "@/components/applies-to";
import { PlanSummary } from "@/components/plan-summary";
import { BulkReferenceCleanup } from "@/components/reference-cleanup";
import { ErrorNote } from "@/components/change-dialog";
import { UnknownOutcome } from "@/components/unknown-outcome";
import { DownloadButton } from "@/components/ldif-block";
import { assessmentLine, bundleText, overallRecovery, recoveryFilename } from "@/lib/recovery";
import { RecoveryLoader } from "@/features/recovery-loader";
import { SavedPlanHeading, SavedPlanLoader } from "@/features/saved-plan-loader";
import { SavePlanButton } from "@/features/save-plan";
import { savedPlanRefusal, sessionMismatch } from "@/lib/saved-plan";
import { ProjectHeading } from "@/features/project";
import { BulkEditHeading } from "@/features/bulk-edit";
import { ManyMembersStaleNote } from "@/components/many-members-note";
import { safeText } from "@/lib/display";
import { recoveryByDefault, undo } from "@/lib/undo";

/**
 * The changeset view: several staged changes, read as one document and applied
 * in order.
 *
 * This is the difference between a tool that edits a directory and one whose
 * output is code. A day's work is rarely one modification; it is a new group,
 * six members added to it, two people moved and one disabled. Reviewing that as
 * one LDIF file and handing it over as one playbook is the thing being claimed
 * on the front page.
 */
export function ChangesetView({
  onBrowse,
}: {
  onBrowse: (dn: string) => void;
}) {
  const staged = useChangeset();
  // A project's plan, staged on its own, keeps its heading over the review:
  // which project, and which directory it was planned against.
  const origin = useChangesetOrigin();
  const queryClient = useQueryClient();
  const [result, setResult] = useState<ChangesetResult | null>(null);
  // The changes the last run sent, as sent. Its outcomes are numbered by
  // these, not by the staged list, which differs whenever a plan dropped
  // something.
  const [sent, setSent] = useState<{ ids: string[]; changes: ChangeRequest[] }>({
    ids: [],
    changes: [],
  });
  // A change the last run sent and never heard back about. While it is
  // staged and unsettled, applying again would resend it.
  const [interrupted, setInterrupted] = useState<{
    id: string;
    resolution: Resolution | null;
    // Held here, not only in the panel: a verdict that empties the basket
    // redraws the panel in the empty layout, and the answer must survive it.
    outcome?: ChangeOutcome;
  } | null>(null);
  // null until the operator touches the box. The default is the single-change
  // dialog's rule over the whole set: a changeset holding a modification, a
  // delete or a rename prepares a bundle unless told not to. It used to start
  // unticked, so the path a delete review recommends -- stage the group
  // cleanup with the delete and apply them together -- was the one path that
  // lost the recovery bundle, and the Undo with it.
  const [recoveryChoice, setPrepareRecovery] = useState<boolean | null>(null);
  const prepareRecovery = recoveryChoice ?? staged.some((s) => recoveryByDefault(s.change.type));
  // Set when a recovery bundle or a saved plan has just been staged, so the
  // plan is made as soon as the staged changes have rendered.
  // An undo of several changes stages them and comes here asking for the plan.
  const [pendingCheck, setPendingCheck] = useState(() => changeset.takeCheckRequest());

  // Moving or removing a row takes the pressed button away from under the
  // keyboard (a removed row, or an arrow that turns disabled at either end),
  // and focus would fall to <body>. The control that takes over is picked
  // when the button is pressed and focused once the list has redrawn; the
  // new order or the removal is read out by a polite live region.
  const [pendingFocus, setPendingFocus] = useState<FocusTarget | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!pendingFocus) return;
    setPendingFocus(null);
    if (pendingFocus.kind === "heading") {
      headingRef.current?.focus();
      return;
    }
    const el = document.querySelector<HTMLElement>(
      `[data-staged-row="${CSS.escape(pendingFocus.id)}"] [data-row-control="${pendingFocus.control}"]`,
    );
    if (el) el.focus();
    else headingRef.current?.focus();
  }, [pendingFocus, staged]);
  const announce = (text: string) =>
    // The same sentence twice in a row is a change a screen reader notices
    // only if the text differs, so the repeat carries an invisible space.
    setAnnouncement((prev) => (prev === text ? `${text}\u00a0` : text));
  const moveRow = (id: string, index: number, delta: number) => {
    const next = focusAfterMove(id, index, delta, staged.length);
    if (!next) return;
    changeset.move(id, delta);
    setPendingFocus(next.target);
    announce(next.announce);
  };
  const removeRow = (id: string, index: number) => {
    const next = focusAfterRemove(
      staged.map((s) => s.id),
      index,
    );
    changeset.remove(id);
    setPendingFocus(next.target);
    announce(next.announce);
  };
  const liveRegion = (
    <div role="status" aria-live="polite" className="sr-only">
      {announcement}
    </div>
  );

  const body = { changes: staged.map((s) => s.change) };

  const preview = useQuery({
    // Keyed on the changes themselves, so reordering re-renders the document
    // rather than showing the previous order's warnings.
    queryKey: ["changeset-preview", body],
    enabled: staged.length > 0,
    retry: false,
    queryFn: async () => unwrap(await api.POST("/changeset/preview", { body })),
  });

  /**
   * The plan, on request rather than on every render.
   *
   * It reads every entry the changeset names, which is real work against
   * somebody's directory; the preview beside it costs nothing because it is
   * rendering, not asking. So this is a button, and the answer it produces is
   * discarded the moment the changeset changes -- a plan about a different set
   * of changes is worse than no plan.
   */
  const [plan, setPlan] = useState<{ for: string; plan: Plan } | null>(null);
  const stagedKey = JSON.stringify(body);
  const current = plan?.for === stagedKey ? plan.plan : null;

  const check = useMutation({
    // reconcile is off: these are changes somebody staged deliberately, each
    // already the operation they meant. Turning an add of an existing entry
    // into a modification is what an imported document wants, not this.
    mutationFn: async () =>
      unwrap(await api.POST("/plan", { body: { ...body, reconcile: false } })),
    onSuccess: (p) => {
      setPlan({ for: stagedKey, plan: p });
      // The refusal asked for a new plan; this is it. Clearing it here, and
      // only here, is what keeps Apply disabled until the operator has seen
      // what the changes would do now.
      apply.reset();
    },
  });

  const recovery = current ? overallRecovery(current.items) : null;
  // A plan that says nothing here is recoverable is a plan whose bundle would
  // be empty. Offering one anyway, two lines under "Recovery unavailable",
  // invited the operator to tick a box that could not do anything.
  const canRecover = recovery === null || recovery.recoverability !== "unavailable";

  /**
   * What applying sends.
   *
   * With a current plan, it is the plan's own records, each carrying the
   * baseline it was planned against -- so the server refuses if the directory
   * has moved since, and so a reconciled record applies as the modification the
   * plan showed rather than the add that produced it. Without one, exactly what
   * it always sent.
   */
  const applyBody: { changes: ChangeRequest[]; recovery?: boolean } = {
    ...(current ? { changes: changesFromPlan(current, body.changes) } : body),
    ...(prepareRecovery && canRecover ? { recovery: true } : {}),
  };
  // A change with an expectation -- one from a recovery bundle or a saved
  // plan -- is only ever applied through a checked plan; the server refuses
  // it otherwise.
  // A saved plan always goes through one too, even one made only of adds,
  // which carry no expectation: that plan is what says it applies whole.
  const needsPlan = staged.some((s) => s.change.expect !== undefined) || origin?.kind === "saved-plan";
  // A saved plan is applied whole or not at all, and only where it was made,
  // as alder apply --plan applies it. The session is checked again here, not
  // only on loading: the basket outlives a reconnect to another server.
  const session = useQuery({
    queryKey: ["session"],
    queryFn: async () => unwrap(await api.GET("/session")),
    enabled: origin?.kind === "saved-plan",
  });
  const wholePlan =
    origin?.kind !== "saved-plan"
      ? null
      : !session.data
        ? "Checking which directory this session is connected to."
        : (sessionMismatch(origin, session.data) ??
          (current ? savedPlanRefusal(applyBody.changes.length, staged.length) : null));

  const apply = useMutation({
    // What is sent travels with the request, so the answer is read against
    // exactly that -- not against whatever is staged when it arrives.
    mutationFn: async (run: { ids: string[]; body: typeof applyBody }) =>
      unwrap(await api.POST("/changeset/apply", { body: run.body })),
    onSuccess: (res, run) => {
      setResult(res);
      setSent({ ids: run.ids, changes: run.body.changes });
      const unknown = unknownId(res, run);
      setInterrupted(unknown ? { id: unknown, resolution: null } : null);
      void queryClient.invalidateQueries({ queryKey: ["entry"] });
      void queryClient.invalidateQueries({ queryKey: ["tree"] });
      void queryClient.invalidateQueries({ queryKey: ["search"] });
      void queryClient.invalidateQueries({ queryKey: ["references"] });
      // Keep what did not apply, in order. The basket ends up holding exactly
      // the work still to do.
      changeset.removeApplied(appliedIds(res, run));
      setPlan(null);
    },
  });

  // Depend on the one stable piece, not the whole mutation. The object
  // useMutation returns is rebuilt on every render, so naming it here ran
  // this effect on every render; the guard made that harmless, which is why
  // nobody noticed, but a dependency list naming something rebuilt every
  // time is a list that says nothing. `mutate` keeps its identity, and
  // pulling it out by name is the form exhaustive-deps can see that in.
  const { mutate: runCheck } = check;
  useEffect(() => {
    // The request can also arrive while this view is open: an Undo from the
    // result panel below stages its changes into the list on screen.
    if (staged.length > 0 && (pendingCheck || changeset.takeCheckRequest())) {
      setPendingCheck(false);
      runCheck();
    }
  }, [pendingCheck, staged.length, runCheck]);

  const previewError = preview.error as ApiFailure | null;
  const applyError = apply.error as ApiFailure | null;
  // A checked plan the server refused because it no longer holds. Apply stays
  // disabled until the operator plans again: re-sending the old plan would be
  // refused again, and silently sending the changes unchecked would be applying
  // something nobody reviewed against the directory as it now is.
  const stalePlan = applyError?.isStalePlan ? applyError : null;
  const data = preview.data;

  const stagedIds = staged.map((s) => s.id);
  const held = heldBy(
    interrupted,
    stagedIds,
    (id) => stagedIds.indexOf(id) + 1,
    current !== null,
  );
  // The check lives in the result panel. Dismissing it before the directory
  // has been read would leave Apply held with no way to release it but
  // deleting the change.
  const mustCheck = held !== null && interrupted?.resolution === null;

  const onVerdict = (outcome: ChangeOutcome) => {
    if (!interrupted) return;
    const resolution = resolve(outcome.verdict);
    if (resolution === "remove") changeset.removeApplied([interrupted.id]);
    setInterrupted({ id: interrupted.id, resolution, outcome });
  };

  const resultPanel = result ? (
    <ResultPanel
      result={result}
      submitted={sent.changes}
      verdict={interrupted?.outcome ?? null}
      onVerdict={onVerdict}
      onDismiss={mustCheck ? undefined : () => setResult(null)}
    />
  ) : null;

  if (staged.length === 0) {
    return (
      <>
      {liveRegion}
      <div className="mx-auto max-w-2xl px-6 py-16">
        {resultPanel}
        <RecoveryLoader canStage onStaged={() => setPendingCheck(true)} />
        <SavedPlanLoader onStaged={() => setPendingCheck(true)} />
        <div className="rounded-lg border border-dashed p-10 text-center">
          <ListChecks className="mx-auto mb-3 size-8 text-muted-foreground" />
          <h2 ref={headingRef} tabIndex={-1} className="text-base font-medium outline-none">
            The changeset is empty
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
            Every change dialog has an <strong>Add to changeset</strong> button
            next to Apply. A table's selection can stage its deletions, and a
            parsed LDIF document or an opened project&apos;s plan can be staged
            whole from the Import tab. Read
            them as one document, apply them in order — or export the lot as a
            single Ansible playbook and never apply them here at all.
          </p>
          <p className="mx-auto mt-3 max-w-md text-xs text-muted-foreground">
            The changeset lives in this tab only. Reloading the page clears it,
            and it is never written to browser storage, because a staged
            password change carries the password.
          </p>
        </div>
      </div>
      </>
    );
  }

  return (
      <>
      {liveRegion}
      <div className="screen-shell mx-auto max-w-6xl px-6 py-8">
        <div className="mb-4 flex items-baseline justify-between gap-4">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-medium outline-none">
            {staged.length} staged change{staged.length === 1 ? "" : "s"}
          </h2>
          <p className="text-sm text-muted-foreground">
            Applied top to bottom, one at a time. LDAP has no transaction across
            entries, so a failure stops the run and reports what already landed.
          </p>
          <AppliesTo />
        </div>
        <Button variant="ghost" size="sm" onClick={() => changeset.clear()}>
          <Trash2 />
          Discard all
        </Button>
      </div>

      {origin ? (
        <div className="mb-4">
          {origin.kind === "project" ? (
            <ProjectHeading origin={origin} />
          ) : origin.kind === "bulk-edit" ? (
            <BulkEditHeading origin={origin} />
          ) : (
            <SavedPlanHeading origin={origin} />
          )}
        </div>
      ) : null}

      {resultPanel}

      <ol className="mb-5 space-y-1.5">
        {staged.map((item, i) => (
          <li
            key={item.id}
            data-staged-row={item.id}
            className="flex items-center gap-3 rounded-md border bg-card px-3 py-2"
          >
            <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
              {i + 1}
            </span>
            <button
              className="min-w-0 flex-1 truncate text-left font-dn text-sm hover:underline"
              title={`Browse to ${safeText(item.change.dn)}`}
              onClick={() => onBrowse(item.change.dn)}
            >
              {safeText(item.label)}
            </button>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon"
                disabled={i === 0}
                title="Move earlier"
                data-row-control="earlier"
                onClick={() => moveRow(item.id, i, -1)}
              >
                <ArrowUp />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                disabled={i === staged.length - 1}
                title="Move later"
                data-row-control="later"
                onClick={() => moveRow(item.id, i, 1)}
              >
                <ArrowDown />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                title="Remove from the changeset"
                data-row-control="remove"
                onClick={() => removeRow(item.id, i)}
              >
                <X />
              </Button>
            </div>
          </li>
        ))}
      </ol>

      {previewError ? (
        <ErrorNote
          title="This changeset cannot be rendered"
          error={previewError}
        />
      ) : null}

      {data?.warnings?.length ? (
        <div className="mb-4 rounded-md border border-warning/40 bg-warning/10 p-3">
          <div className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-warning-tint-foreground">
            <AlertTriangle className="size-4" />
            About the order of these changes
          </div>
          <ul className="ml-5 list-disc space-y-1 text-sm text-warning-tint-foreground/90">
            {data.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">
            Alder will not reorder these for you. Moving an entry under
            something created later is a legitimate thing to want, and guessing
            which of the two you meant would change what you reviewed.
          </p>
        </div>
      ) : null}

      <div className="mb-4 flex items-center gap-3">
        <Button
          variant="outline"
          size="sm"
          disabled={check.isPending}
          onClick={() => check.mutate()}
        >
          {check.isPending ? (
            <Loader2 className="animate-spin" />
          ) : (
            <SearchCheck />
          )}
          {current ? "Check again" : "Check against the directory"}
        </Button>
        <p className="text-xs text-muted-foreground">
          {current
            ? "Applying will send what the plan found, and the server will refuse it if the directory has moved since."
            : "Reads every entry these changes name and reports what each would actually do. Writes nothing."}
        </p>
      </div>

      {check.error ? (
        <div className="mb-4">
          <ErrorNote
            title="The directory could not be checked"
            error={check.error as ApiFailure}
          />
        </div>
      ) : null}

      {current ? <PlanSummary plan={current} whole={origin?.kind === "saved-plan"} /> : null}
      {current && origin?.kind !== "saved-plan" ? (
        <BulkReferenceCleanup
          plan={current}
          staged={body.changes}
          onStaged={() => setPendingCheck(true)}
        />
      ) : null}
      {current && origin?.kind !== "saved-plan" ? <SavePlanButton plan={current} staged={body.changes} /> : null}
      {wholePlan ? <p className="mb-4 text-xs text-warning-tint-foreground">{wholePlan}</p> : null}
      {needsPlan && !current ? (
        <p className="mb-4 text-xs text-warning-tint-foreground">
          These include changes that expect an entry as it was, from a recovery
          bundle or a saved plan, which are applied only through a checked plan.
        </p>
      ) : null}

      {preview.isPending ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Rendering the document…
        </div>
      ) : null}

      {data ? (
        <Tabs defaultValue="ldif">
          <TabsList className="mb-3">
            <TabsTrigger value="ldif">LDIF</TabsTrigger>
            <TabsTrigger value="ansible">Ansible playbook</TabsTrigger>
          </TabsList>

          <TabsContent value="ldif">
            <LdifBlock text={data.ldif} filename="changeset.ldif" />
            <p className="mt-2 text-xs text-muted-foreground">
              One document, in the order above. This is exactly what applying
              will send, record by record.
            </p>
          </TabsContent>

          <TabsContent value="ansible">
            <LdifBlock
              text={data.ansiblePlaybook ?? ""}
              language="yaml"
              filename="changeset.yaml"
            />
            <p className="mt-2 text-xs text-muted-foreground">
              A single playbook, runnable as it stands once the connection
              variables are supplied. Every task is idempotent, so re-running it
              against a directory already in this state changes nothing.
            </p>
          </TabsContent>
        </Tabs>
      ) : null}

      {stalePlan ? (
        <div className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3">
          <div className="mb-1 flex items-center gap-1.5 text-sm font-medium text-warning-tint-foreground">
            <AlertTriangle className="size-4" />
            {stalePlan.code === "plan_mismatch"
              ? "These changes are not the ones that were planned"
              : "The directory has changed since this plan was made"}
          </div>
          <p className="text-sm text-warning-tint-foreground/90">
            {safeText(stalePlan.message)}
          </p>
          {stalePlan.affected?.length ? (
            <ul className="mt-2 ml-5 list-disc space-y-0.5 text-xs text-warning-tint-foreground/90">
              {stalePlan.affected.map((a) => (
                <li key={a.index}>
                  Change {a.index + 1}: <span className="font-dn">{safeText(a.dn)}</span>
                  {stalePlan.code !== "plan_mismatch" ? (
                    <ManyMembersStaleNote change={applyBody.changes[a.index]} />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="mt-3 flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={check.isPending}
              onClick={() => check.mutate()}
            >
              {check.isPending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <SearchCheck />
              )}
              Recompute plan
            </Button>
            <span className="text-xs text-muted-foreground">
              Applying stays disabled until you have seen the new plan.
            </span>
          </div>
        </div>
      ) : applyError ? (
        <div className="mt-4">
          <ErrorNote
            title="The changeset could not be applied"
            error={applyError}
          />
        </div>
      ) : null}

      {held ? (
        <p className="mt-4 flex items-center gap-1.5 text-sm text-warning-tint-foreground">
          <CircleHelp className="size-4 shrink-0" />
          {held}
        </p>
      ) : null}

      <div className="mt-5 flex flex-wrap items-center justify-end gap-3 border-t pt-4">
        {recovery ? (
          <span
            className={`mr-auto text-xs ${recovery.recoverability === "exact" ? "text-muted-foreground" : "text-warning-tint-foreground"}`}
          >
            {assessmentLine(recovery)}
          </span>
        ) : null}
        {canRecover ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={prepareRecovery}
              onChange={(e) => setPrepareRecovery(e.target.checked)}
            />
            Prepare a recovery bundle
          </label>
        ) : (
          <span className="text-sm text-muted-foreground">
            No recovery bundle: nothing in this plan can be put back from one.
          </span>
        )}
        <Button
          disabled={!data || apply.isPending || stalePlan !== null || held !== null || (needsPlan && !current) || (current !== null && applyBody.changes.length === 0) || wholePlan !== null}
          onClick={() => {
            setResult(null);
            apply.mutate({ ids: sentIds(stagedIds, current), body: applyBody });
          }}
        >
          {apply.isPending ? <Loader2 className="animate-spin" /> : null}
          {current
            ? `Apply ${applyBody.changes.length} of ${staged.length} in order`
            : `Apply ${staged.length} change${staged.length === 1 ? "" : "s"} in order`}
          {/* A saved plan's host is where it was made; where this applies is
              the session's, which the heading above already names. */}
          {origin?.kind === "project" ? ` to ${safeText(origin.host)}` : ""}
        </Button>
      </div>
    </div>
    </>
  );
}

/**
 * What the run actually did, per change.
 *
 * It stays on screen after the basket empties, because "it worked" is a claim
 * the user should be able to check against the list they submitted rather than
 * infer from the absence of an error.
 */
// What the run did, when one of its changes cannot be accounted for.
//
// "Nothing was applied" is the sentence that must not survive an unknown
// outcome: the interrupted change may well have been applied, and a reader
// who believes nothing happened will stage it again.
function headline(result: ChangesetResult, hasUnknown: boolean): string {
  const stoppedAt = (result.failedIndex ?? 0) + 1;
  if (result.failedIndex === undefined) {
    return result.appliedCount === 1 ? "The change applied." : `All ${result.appliedCount} changes applied.`;
  }
  if (hasUnknown) {
    return result.appliedCount === 0
      ? `Stopped at change ${stoppedAt}, whose outcome is unknown.`
      : `Stopped at change ${stoppedAt}, whose outcome is unknown, after applying ${result.appliedCount}.`;
  }
  return result.appliedCount === 0
    ? `Stopped at change ${stoppedAt}. Nothing was applied.`
    : `Stopped at change ${stoppedAt}, after applying ${result.appliedCount}.`;
}

function ResultPanel({
  result,
  submitted,
  verdict,
  onVerdict,
  onDismiss,
}: {
  result: ChangesetResult;
  /* The changes as they were sent. An outcome names an index, and checking
     what became of one needs the change itself, not a reconstruction of it:
     asking the directory the wrong question would get a confident wrong
     answer. */
  submitted: ChangeRequest[];
  /** What the directory said about the interrupted change, once checked. */
  verdict: ChangeOutcome | null;
  onVerdict: (outcome: ChangeOutcome) => void;
  /** Absent while dismissing would lose the only way to check. */
  onDismiss?: () => void;
}) {
  const failed = result.failedIndex !== undefined;
  // The one change in the run whose outcome nobody knows, if there is one.
  // It stops the run the way a failure does, and it is not one.
  const unknown = result.outcomes.find((o) => o.state === "unknown");
  // Bound here so the type narrows: the panel needs the change itself, and
  // an outcome can name an index the caller no longer holds.
  const unknownChange = unknown ? submitted[unknown.index] : undefined;
  return (
    <div
      className={`mb-5 rounded-md border p-3 ${
        failed
          ? "border-warning/40 bg-warning/10"
          : "border-success/40 bg-success/10"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div
          className={`flex items-center gap-1.5 text-sm font-medium ${
            failed ? "text-warning-tint-foreground" : "text-success-tint-foreground"
          }`}
        >
          {failed ? (
            <ShieldAlert className="size-4" />
          ) : (
            <Check className="size-4" />
          )}
          {headline(result, unknown !== undefined)}
        </div>
        {onDismiss ? (
          <Button variant="ghost" size="icon" onClick={onDismiss} title="Dismiss">
            <X />
          </Button>
        ) : null}
      </div>

      {result.recovery ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-3 rounded border bg-card p-2 text-xs">
          <span className={result.recovery.recoverability === "exact" ? "text-muted-foreground" : "text-warning-tint-foreground"}>
            {assessmentLine({
              recoverability: result.recovery.recoverability,
              reasons: result.recovery.steps.flatMap((s) => s.reasons ?? []),
            })}
            {" "}for the {result.recovery.steps.length} applied change{result.recovery.steps.length === 1 ? "" : "s"}.
            Not kept by Alder: download it now.
          </span>
          <DownloadButton
            text={bundleText(result.recovery)}
            filename={recoveryFilename(result.recovery)}
            label="Download recovery bundle"
            mime="application/json"
          />
          {/* The same Undo as the single-change toast: the compensating
              changes are opened for review, never applied from here. */}
          {result.recovery.recoverability !== "unavailable" ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => result.recovery && undo.request(result.recovery)}
            >
              <Undo2 />
              Undo
            </Button>
          ) : null}
        </div>
      ) : null}

      {unknownChange ? (
        <div className="mt-2.5">
          <UnknownOutcome change={unknownChange} resolved={verdict} onResolved={onVerdict} />
        </div>
      ) : null}

      <ul className="mt-2.5 space-y-1">
        {result.outcomes.map((o) => (
          <li key={o.index} className="flex items-start gap-2 text-sm">
            <span className="mt-0.5 shrink-0">
              {o.applied ? (
                <Check className="size-3.5 text-success" />
              ) : o.state === "unknown" ? (
                // Not a cross. A cross says it did not happen, and that is
                // the one thing nobody knows about this change.
                <CircleHelp className="size-3.5 text-warning-tint-foreground" />
              ) : o.error ? (
                <X className="size-3.5 text-destructive" />
              ) : (
                <Minus className="size-3.5 text-muted-foreground" />
              )}
            </span>
            <span className="min-w-0">
              <span className="font-dn">{safeText(o.summary)}</span>
              {o.state === "unknown" ? (
                <span className="ml-2 text-warning-tint-foreground">
                  may already have been applied
                </span>
              ) : o.error ? (
                <>
                  <span className="ml-2 text-destructive">
                    {safeText(o.error.message)}
                    {o.error.serverMessage ? ` — ${safeText(o.error.serverMessage)}` : null}
                  </span>
                  {/* What to do about it, which the server works out from the
                      code and the change; the code alone rarely says. */}
                  {o.error.hint ? (
                    <span className="mt-0.5 block text-xs text-foreground/80">{safeText(o.error.hint)}</span>
                  ) : null}
                </>
              ) : !o.applied ? (
                <span className="ml-2 text-muted-foreground">
                  not attempted
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>

      {failed ? (
        <p className="mt-2.5 text-xs text-muted-foreground">
          The changes that applied are done and nothing reverses them by itself —
          LDAP has no transaction spanning entries.{" "}
          {unknown
            ? // "Resumes rather than repeats" is untrue of the one change
              // nobody can account for: applying again would send it again.
              "The rest are still staged, in order. Applying again is held until the directory has been checked for the interrupted change: if it landed, it leaves the changeset; if it did not, it is planned again first."
            : "The ones that did not are still staged, in order, so fixing the failure and applying again resumes rather than repeats."}
        </p>
      ) : null}
    </div>
  );
}
