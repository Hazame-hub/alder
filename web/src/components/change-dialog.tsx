import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CircleCheck, ListChecks, Loader2, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ApplyResult, ChangeRequest } from "@/lib/api";
import { reviewSingleChange } from "@/lib/single-plan";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogBody,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { LdifBlock } from "@/components/ldif-block";
import { PlanImpactList, PlanRow } from "@/components/plan-summary";
import { changeset } from "@/lib/changeset";
import { canNavigate, navigate } from "@/lib/navigate";
import { AccessDialog } from "@/features/access";
import { PolicyDialog } from "@/features/policy";
import { safeText } from "@/lib/display";
import { UnknownOutcome } from "@/components/unknown-outcome";
import { bench } from "@/lib/snapshot-bench";
import { toast } from "@/lib/toast";
import { AppliesTo } from "@/components/applies-to";
import { ManyMembersStaleNote } from "@/components/many-members-note";
import { recoveryByDefault, undo } from "@/lib/undo";
import { ReferenceCleanup } from "@/components/reference-cleanup";

/**
 * ChangeDialog is the confirmation step every single change goes through.
 *
 * The components that build a ChangeRequest — the entry editor, rename, delete,
 * a password, a membership, a schema definition — hand it here, and this dialog
 * plans it against the directory before anything else: what the change would
 * do, the problems and impact that planning finds, and the exact LDIF the
 * server rendered from that plan. Applying sends the reviewed change with the
 * plan's token, so the server refuses it if the directory has moved since, or
 * if it is somehow not the change that was planned.
 *
 * A refused plan is never replanned and applied in one step. The operator asks
 * for a new plan, sees it, and only then can apply it.
 *
 * With "Prepare a recovery bundle" ticked -- the default for a modification, a
 * delete and a rename -- the server returns a bundle once the change has
 * applied. The dialog closes and the "Change applied" toast offers Undo, which
 * opens the compensating change in this same review (components/undo-dialog),
 * where the bundle can also be downloaded. Alder keeps no copy: a bundle is
 * gone with the toast unless Undo was opened.
 */
export function ChangeDialog({
  change,
  open,
  onOpenChange,
  onApplied,
  onStaged,
  title,
  destructive,
  aside,
  onDeleteWithContents,
}: {
  change: ChangeRequest | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplied?: (result: ApplyResult) => void;
  onStaged?: () => void;
  title?: string;
  destructive?: boolean;
  /** Shown above the plan: what this change is part of, when that matters. */
  aside?: ReactNode;
  /**
   * For a delete the plan refuses because the entry has children: the way to
   * the action that deletes them too. Offered in place of staging a change
   * the plan already knows will be refused.
   */
  onDeleteWithContents?: () => void;
}) {
  const queryClient = useQueryClient();
  // null until the operator touches the box, so the default follows the change
  // the dialog is showing rather than the one it was first mounted with.
  const [recoveryChoice, setRecoveryChoice] = useState<boolean | null>(null);
  const prepareRecovery = recoveryChoice ?? recoveryByDefault(change?.type);
  const planned = useQuery({
    queryKey: ["change-plan", change],
    enabled: open && change !== null,
    retry: false,
    // A plan is replaced only when the operator asks for it. Refetching on
    // focus or reconnect would swap the plan being reviewed for another one
    // underneath the Apply button; and nothing is kept once the dialog closes,
    // so reopening it always plans afresh.
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () =>
      unwrap(
        await api.POST("/plan", {
          body: { changes: [change as ChangeRequest], reconcile: false },
        }),
      ),
  });

  const review = planned.data && change ? reviewSingleChange(planned.data, change) : null;
  const item = review?.item;
  const preview = item?.preview;
  const recoverable = item?.recovery !== undefined && item.recovery.recoverability !== "unavailable";

  const apply = useMutation({
    mutationFn: async () => {
      if (review?.state !== "apply") throw new Error("There is no planned change to apply.");
      const wantRecovery = prepareRecovery && recoverable;
      return unwrap(
        await api.POST("/changes/apply", {
          params: { query: wantRecovery ? { recovery: true } : {} },
          body: review.body,
        }),
      );
    },
    onSuccess: (result) => {
      // An entry that is gone, or under another name, is not read again: a
      // refetch of it is a 404 in the console after every delete and rename.
      if (change && (change.type === "delete" || change.type === "modrdn")) {
        queryClient.removeQueries({ queryKey: ["entry", change.dn], exact: true });
      }
      void queryClient.invalidateQueries({ queryKey: ["entry"] });
      void queryClient.invalidateQueries({ queryKey: ["tree"] });
      void queryClient.invalidateQueries({ queryKey: ["search"] });
      // Member of, Referenced by and the cleanup offer all read this.
      void queryClient.invalidateQueries({ queryKey: ["references"] });
      // A comparison on the snapshots screen has "the directory now" on one
      // side, and the directory has just moved. Said here as well as in the
      // changeset, because a single change -- an unlock, an index, an edit
      // -- never passes through the changeset at all, and the comparison
      // has no other way of knowing.
      bench.markStale();
      // The dialog closes, so something has to say the change went in. Undo is
      // one click from here: it opens the compensating change for review, and
      // nothing is written until that review is applied.
      const bundle = result.recovery;
      toast.show({
        title: "Change applied",
        description: preview?.summary ?? item?.dn,
        action:
          bundle && bundle.recoverability !== "unavailable"
            ? { label: "Undo", run: () => undo.request(bundle) }
            : undefined,
      });
      setRecoveryChoice(null);
      apply.reset();
      onOpenChange(false);
      onApplied?.(result);
    },
  });

  const close = () => {
    setRecoveryChoice(null);
    apply.reset();
    onOpenChange(false);
  };

  const planError = planned.error as ApiFailure | null;
  const applyError = apply.error instanceof ApiFailure ? apply.error : null;
  // The server refused the plan: the directory moved, or the request was not
  // the planned change. Apply stays disabled until a new plan has been shown.
  const stale = applyError?.isStalePlan ? applyError : null;
  const replanning = planned.isFetching;
  // A change sent and never answered for. The panel says Alder will not send
  // it again by itself, and the dialog must not then offer to: applying or
  // staging this reviewed change again would resend it, against a review of
  // a directory that may since have moved. The way back is a fresh plan.
  const outcomeUnknown = applyError?.code === "write_outcome_unknown";
  const canApply =
    review?.state === "apply" && !apply.isPending && !replanning && !stale && !outcomeUnknown;
  // A rename the plan already says cannot happen (the new name is taken, the
  // new parent is missing) is not worth queueing either: Apply is disabled for
  // it, and Add to changeset staged it anyway, to be refused later. An add
  // stays stageable, because the usual fix for its conflict -- a missing
  // parent -- is to stage the parent in front of it.
  const renameConflict = change?.type === "modrdn" && review?.state === "blocked";
  // A delete of an entry with children is refused by the directory, and the
  // plan says so. Staging it only queued that refusal; the action that does
  // what was meant is Delete with contents.
  const hasChildren =
    change?.type === "delete" && review?.state === "blocked" && item?.problem?.code === "has_children";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else onOpenChange(next);
      }}
    >
      <DialogContent wide>
        <DialogHeader>
          <DialogTitle>{title ?? "Review this change"}</DialogTitle>
          <DialogDescription>
            {preview ? (
              <span className="font-dn">{safeText(preview.summary)}</span>
            ) : item ? (
              <span className="font-dn">{safeText(item.dn)}</span>
            ) : (
              "Planning against the directory…"
            )}
          </DialogDescription>
        </DialogHeader>

          <DialogBody className="space-y-4">
            <AppliesTo />
            {aside}
            {replanning ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Planning against the directory…
              </div>
            ) : null}

            {planError && !replanning ? (
              <ErrorNote title="This change cannot be planned" error={planError} />
            ) : null}

            {planned.data && item && !replanning ? (
              <>
                <div className="space-y-2">
                  <ol className="rounded-md border">
                    <PlanRow item={item} />
                  </ol>
                  <PlanImpactList plan={planned.data} />
                </div>

                {/* The fix for what the impact line above counts, staged with
                    the change rather than applied beside it. */}
                {change && review?.state === "apply" && canNavigate() ? (
                  <ReferenceCleanup
                    change={change}
                    onStaged={() => {
                      close();
                      navigate({ view: "changeset" });
                    }}
                  />
                ) : null}

                {review?.state === "apply" && recoverable ? (
                  <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 accent-primary"
                      checked={prepareRecovery}
                      onChange={(e) => setRecoveryChoice(e.target.checked)}
                    />
                    <span>
                      <span className="font-medium">Prepare a recovery bundle</span>
                      <span className="block text-xs text-muted-foreground">
                        Lets you undo from the confirmation once the change has
                        applied, and download the bundle. Undoing is a new change,
                        planned and reviewed like this one.
                      </span>
                    </span>
                  </label>
                ) : null}

                {review?.state === "nothing" ? (
                  <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
                    <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" />
                    <div>
                      <div className="font-medium">No changes required.</div>
                      <p className="text-muted-foreground">
                        The directory already holds what this change describes, so
                        applying it would write nothing.
                      </p>
                    </div>
                  </div>
                ) : null}

                {review?.state === "blocked" ? (
                  <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-tint-foreground">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <div>
                      <div className="font-medium">This change would not apply as things stand.</div>
                      {item.reason ? <p className="text-warning-tint-foreground/90">{item.reason}</p> : null}
                      {hasChildren ? (
                        <p className="mt-1 text-warning-tint-foreground/90">
                          {onDeleteWithContents
                            ? "To delete it with everything under it, use Delete with contents, which stages every entry below it, deepest first."
                            : "To delete it with everything under it, use More → Delete with contents on the entry."}
                        </p>
                      ) : null}
                      {hasChildren && onDeleteWithContents ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="mt-2 text-destructive hover:bg-destructive/10"
                          onClick={() => {
                            close();
                            onDeleteWithContents();
                          }}
                        >
                          <Trash2 />
                          Delete with contents…
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {preview?.warnings?.length ? (
                  <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
                    <div className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-warning-tint-foreground">
                      <AlertTriangle className="size-4" />
                      Read this before applying
                    </div>
                    <ul className="ml-5 list-disc space-y-1 text-sm text-warning-tint-foreground/90">
                      {preview.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                    <p className="mt-2 text-xs text-muted-foreground">
                      Nothing here blocks the change. The directory decides, and you
                      can still apply this.
                    </p>
                  </div>
                ) : null}

                {preview ? (
                  <Tabs defaultValue="ldif">
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <TabsList>
                        <TabsTrigger value="ldif">LDIF</TabsTrigger>
                        <TabsTrigger value="ansible">Ansible</TabsTrigger>
                      </TabsList>
                      {preview.affectedAttributes?.length ? (
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-xs text-muted-foreground">touches</span>
                          {preview.affectedAttributes.map((a) => (
                            <Badge key={a} variant="outline" className="font-mono">
                              {a}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <TabsContent value="ldif">
                      <LdifBlock text={preview.ldif} filename="change.ldif" />
                      <p className="mt-2 text-xs text-muted-foreground">
                        {change?.type === "setpassword"
                          ? "A password is set by an extended operation, which has no LDIF; this is the equivalent ldappasswd command, without the password."
                          : "The exact change record this plan will send, rendered by the server from the plan itself."}
                        {/* Folding is worth a word only where a line is long enough to fold. */}
                        {change?.type !== "setpassword" && preview.ldif.split("\n").some((l) => l.length > 76)
                          ? " The download is folded at 76 columns as RFC 2849 asks; what you see here is not."
                          : null}
                      </p>
                    </TabsContent>

                    <TabsContent value="ansible">
                      <LdifBlock text={preview.ansible} language="yaml" filename="change.task.yaml" />
                      <p className="mt-2 text-xs text-muted-foreground">
                        Rendered from the same change record as the LDIF. The
                        connection settings are variables on purpose: a bind password
                        does not belong in a generated file.
                      </p>
                    </TabsContent>
                  </Tabs>
                ) : null}
              </>
            ) : null}

            {stale ? (
              <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
                <div className="mb-1 flex items-center gap-1.5 text-sm font-medium text-warning-tint-foreground">
                  <AlertTriangle className="size-4" />
                  {stale.code === "plan_mismatch"
                    ? "This is not the change that was planned"
                    : "The directory has changed since this plan was made"}
                </div>
                <p className="text-sm text-warning-tint-foreground/90">{safeText(stale.message)}</p>
                {stale.affected?.length ? (
                  <ul className="mt-2 ml-5 list-disc space-y-0.5 text-xs text-warning-tint-foreground/90">
                    {stale.affected.map((a) => (
                      <li key={a.index} className="font-dn">
                        {safeText(a.dn)}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {stale.code !== "plan_mismatch" ? <ManyMembersStaleNote change={change} /> : null}
                <div className="mt-3 flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={replanning}
                    onClick={() => {
                      apply.reset();
                      void planned.refetch();
                    }}
                  >
                    {replanning ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                    Recompute plan
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    Applying stays disabled until you have seen the new plan.
                  </span>
                </div>
              </div>
            ) : null}

            {/*
              An interrupted change is not a refused one, and the two must not
              share a panel. "The directory refused this change" is false when
              the directory may never have been asked -- and a reader who
              believes it will make the change again, which is the one thing
              that must not follow from this state.
            */}
            {applyError && !stale ? (
              applyError.code === "write_outcome_unknown" ? (
                <UnknownOutcome change={change as ChangeRequest} />
              ) : (
                <ErrorNote title="The directory refused this change" error={applyError} />
              )
            ) : null}
          </DialogBody>

        <DialogFooter>
          <>
              <Button variant="outline" onClick={close}>
                Cancel
              </Button>
              {/*
                Staging queues the reviewed ChangeRequest. The changeset plans it
                again, with everything staged beside it, before it can be applied;
                a change that would do nothing is not worth queueing.
              */}
              <Button
                variant="outline"
                disabled={
                  !review || review.state === "nothing" || apply.isPending || replanning || outcomeUnknown ||
                  renameConflict || hasChildren
                }
                title={
                  renameConflict
                    ? "The plan found a conflict for this rename; staging it would only stage a refusal."
                    : hasChildren
                      ? "The entry has children, so the directory would refuse this delete; staging it would only stage a refusal."
                      : undefined
                }
                onClick={() => {
                  changeset.add(change as ChangeRequest, stagedLabel(change as ChangeRequest, preview?.summary, item?.dn));
                  close();
                  onStaged?.();
                }}
              >
                <ListChecks />
                Add to changeset
              </Button>
              <Button
                variant={destructive ? "destructive" : "default"}
                disabled={!canApply}
                onClick={() => apply.mutate()}
              >
                {apply.isPending ? <Loader2 className="animate-spin" /> : null}
                {review?.state === "nothing"
                  ? "Nothing to apply"
                  : destructive
                    ? "Apply and delete"
                    : "Apply to the directory"}
              </Button>
          </>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ErrorNote({
  title,
  error,
  messageInTitle = false,
}: {
  title: string;
  error: ApiFailure;
  /** The title already is the server's message, so it is not repeated below. */
  messageInTitle?: boolean;
}) {
  // A failure that is not an ApiFailure never reached Alder: the browser's
  // fetch failed, and its own words ("Failed to fetch") say nothing about
  // which server is down. Alder's are put in front of them.
  if (!(error instanceof ApiFailure)) {
    return (
      <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/8 p-3">
        <div className="flex items-center gap-1.5 text-sm font-medium text-destructive-tint-foreground">
          <ShieldAlert className="size-4" />
          {messageInTitle ? safeText(title) : title}
        </div>
        <p className="mt-1 text-sm">
          Alder did not answer, so nothing reached the directory. The Alder
          server or the network to it is down; try again once it is back.
        </p>
        {!messageInTitle && (error as unknown) instanceof Error && (error as Error).message ? (
          <p className="mt-1 font-mono text-xs text-muted-foreground">{safeText((error as Error).message)}</p>
        ) : null}
      </div>
    );
  }
  return (
    // An alert, so a screen reader says it when it appears: focus moves to
    // the field for a wrong password and nowhere at all for the rest.
    <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/8 p-3">
      <div className="flex items-center gap-1.5 text-sm font-medium text-destructive-tint-foreground">
        <ShieldAlert className="size-4" />
        {messageInTitle ? safeText(title) : title}
      </div>
      {messageInTitle ? null : <p className="mt-1 text-sm">{safeText(error.message)}</p>}
      {/*
        The likely cause comes before the raw diagnostic and the code. A result
        code is what the server said; the hint is what to do about it, and that
        is what the reader wants first.
      */}
      {error.hint ? <p className="mt-1.5 text-sm">{safeText(error.hint)}</p> : null}
      {error.serverMessage ? (
        <p className="mt-1 text-sm">
          The directory said: <q>{safeText(error.serverMessage)}</q>
        </p>
      ) : null}
      {error.detail ? (
        <p className="mt-1 font-mono text-xs text-muted-foreground">{safeText(error.detail)}</p>
      ) : null}
      {error.ldapCode !== undefined ? (
        <p className="mt-1 text-xs text-muted-foreground">
          LDAP result code {error.ldapCode}
        </p>
      ) : null}
      {error.remedy ? <RemedyAction remedy={error.remedy} /> : null}
    </div>
  );
}

/**
 * Where to look about a refusal.
 *
 * The hint above says what the code usually means. This is the way into the
 * screen that answers it -- the access rules on the entry, the password policy
 * in force, the schema definition, the parent that is not there. It is a
 * pointer and says so: opening it is reading, never a retry, and nothing here
 * changes what was refused.
 */
function RemedyAction({ remedy }: { remedy: NonNullable<ApiFailure["remedy"]> }) {
  const [open, setOpen] = useState(false);
  const dn = remedy.dn ?? "";

  // Not a screen: the session needs a second identity, which is a decision
  // made at the connection, so there is nowhere to send anybody.
  if (remedy.kind === "config-identity") {
    return <p className="mt-2 text-sm">{safeText(remedy.label)}.</p>;
  }
  if (!dn) return null;

  const act = () => {
    switch (remedy.kind) {
      case "access":
      case "policy":
        setOpen(true);
        return;
      case "schema":
        navigate({ view: "schema", find: remedy.attribute });
        return;
      case "parent":
        navigate({ view: "browse", dn });
        return;
    }
  };

  return (
    <div className="mt-2">
      <Button variant="outline" size="sm" onClick={act} disabled={!canNavigate() && remedy.kind !== "access" && remedy.kind !== "policy"}>
        {safeText(remedy.label)}
      </Button>
      {remedy.kind === "access" ? <AccessDialog dn={dn} open={open} onOpenChange={setOpen} /> : null}
      {remedy.kind === "policy" ? <PolicyDialog dn={dn} open={open} onOpenChange={setOpen} /> : null}
    </div>
  );
}

/**
 * The changeset row's label for a change staged from this dialog. A delete
 * reads "Delete <DN>", as from a table's selection or Delete with contents;
 * the plan's summary for it said "delete <DN>", and a delete the plan found a
 * conflict for had no summary and was labelled with the bare DN. Exported
 * for its test.
 */
export function stagedLabel(change: ChangeRequest, summary?: string, dn?: string): string {
  if (change.type === "delete") return `Delete ${change.dn}`;
  return summary ?? dn ?? change.dn ?? "change";
}
