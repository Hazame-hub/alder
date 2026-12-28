import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, LockOpen, Loader2, ShieldAlert, Timer } from "lucide-react";
import { api, ApiFailure, unwrap, type ChangeRequest } from "@/lib/api";
import type { components } from "@/lib/api.gen";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { safeText } from "@/lib/display";
import { ActionTrigger } from "@/components/action-menu";

type PolicyReport = components["schemas"]["PolicyReport"];
type PolicySetting = components["schemas"]["PolicySetting"];

/**
 * The password policy in force on this entry, and what the server records
 * about the account.
 *
 * The sibling of the access view, and the same rule: this says what the server
 * holds and where, and it does not decide whether a bind would succeed. The
 * three things an operator is actually hunting for -- is it locked, when did
 * the password change, and which policy applies to *this* account rather than
 * to everybody -- are each in a different place, and two of them are
 * operational attributes nobody reads by accident.
 */
export function PolicyButton({ dn }: { dn: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ActionTrigger
        icon={<Timer />}
        onSelect={() => setOpen(true)}
        title="The password policy in force here, and what the server records about this account"
      >
        Policy
      </ActionTrigger>
      <PolicyDialog dn={dn} open={open} onOpenChange={setOpen} />
    </>
  );
}

/** The same report, opened by a refusal that points here. */
export function PolicyDialog({
  dn,
  open,
  onOpenChange,
}: {
  dn: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const setOpen = onOpenChange;

  const report = useQuery<PolicyReport, ApiFailure>({
    queryKey: ["policy", dn],
    enabled: open,
    retry: false,
    queryFn: async () => unwrap(await api.GET("/policy", { params: { query: { dn } } })),
  });

  const state = report.data?.state;
  const policy = report.data?.policy;

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="screen-shell max-w-3xl">
          <DialogHeader className="border-b border-border pb-4">
            <p className="screen-kicker">Account protection</p>
            <DialogTitle className="text-xl tracking-tight">Password policy and account state</DialogTitle>
            <DialogDescription>
              <span className="font-dn">{safeText(dn)}</span>
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">

          {report.isPending ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Reading the policy and the account's state.
            </p>
          ) : null}
          {report.isError ? <ErrorNote title="The policy could not be read" error={report.error} /> : null}

          {report.data ? (
            <div className="space-y-3">
              {state?.locked ? (
                <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/8 p-3">
                  <p className="flex items-start gap-2 text-sm text-destructive">
                    <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                    <span>{safeText(state.lockedDetail) || "This account is locked."}</span>
                  </p>
                  {/* The screen that knows the answer can now act on it. It
                      used to hand the reader to the import screen to type an
                      LDIF modify by hand -- seventeen interactions between
                      knowing and fixing, measured in an audit. */}
                  {report.data.unlock ? (
                    <UnlockAction dn={dn} unlock={report.data.unlock} />
                  ) : (
                    <p className="text-xs text-destructive/80">
                      Alder does not recognise this kind of lock, so it offers no change for it —
                      clearing it is a change to make by hand.
                    </p>
                  )}
                </div>
              ) : null}
              {state?.mustChange ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-tint-foreground">
                  The password must be changed at the next bind.
                </p>
              ) : null}

              <div className="rounded-md border p-3">
                <div className="mb-1 text-sm font-medium">What the server records about this account</div>
                {state && state.attributes.length > 0 ? (
                  <SettingList settings={state.attributes} />
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Nothing yet: the server records these as things happen — a password change, a failed
                    bind, a lock — and none has on this account.
                  </p>
                )}
              </div>

              <div className="rounded-md border p-3">
                <div className="mb-1 flex flex-wrap items-center gap-2 text-sm font-medium">
                  The policy in force
                  {policy ? (
                    <Badge variant={policy.source === "entry" ? "success" : "outline"}>
                      {policy.source === "entry"
                        ? "named by this entry"
                        : policy.source === "default"
                          ? "the server's default"
                          : "not found"}
                    </Badge>
                  ) : null}
                </div>
                {policy ? (
                  <>
                    <p className="text-xs text-muted-foreground">{safeText(policy.why)}</p>
                    {policy.dn ? (
                      <p className="mt-0.5 font-dn text-xs [overflow-wrap:anywhere]">{safeText(policy.dn)}</p>
                    ) : null}
                    {policy.settings.length > 0 ? (
                      <div className="mt-2">
                        <SettingList settings={policy.settings} />
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>

              {(report.data.unread ?? []).map((unread) => (
                <p key={unread.where} className="rounded-md border p-3 text-xs">
                  <span className="font-dn">{safeText(unread.where)}</span> could not be read, so this is
                  not the whole answer — {safeText(unread.reason)}.
                </p>
              ))}

              <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-tint-foreground">
                {report.data.disclaimer}
              </p>
            </div>
          ) : null}
          </DialogBody>

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SettingList({ settings }: { settings: PolicySetting[] }) {
  return (
    <ul className="grid gap-x-4 gap-y-0.5 text-xs sm:grid-cols-2">
      {settings.map((s) => (
        <li key={s.key} className="flex flex-wrap items-baseline gap-1.5">
          {/* The label and the attribute, both visible. Putting the attribute
              in a tooltip hid it from anyone reading with a screen reader and
              made the accessible name the raw attribute rather than the
              words. */}
          <span>{safeText(s.label) || <code className="font-mono">{safeText(s.key)}</code>}</span>
          {/* The server's reading first where it gave one -- a lock time as
              a date, not 20261225101112Z -- and the stored value after the
              attribute name, small, for anyone matching it to an LDIF. */}
          <span className="font-medium [overflow-wrap:anywhere]">{safeText(s.detail || s.values.join(", "))}</span>
          {s.label ? (
            <code className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
              {safeText(s.key)}
              {s.detail ? `: ${safeText(s.values.join(", "))}` : null}
            </code>
          ) : s.detail ? (
            <code className="font-mono text-[11px] text-muted-foreground">{safeText(s.values.join(", "))}</code>
          ) : null}
        </li>
      ))}
    </ul>
  );
}


/**
 * The unlock, offered where the badge is -- in the entry header, beside the
 * red "account locked".
 *
 * The badge is read from attributes already in hand, so it costs nothing and
 * appears before anything is opened. The change that clears the lock is not:
 * it is derived by the server from the state it read, so this asks for it.
 * That is one request on a locked entry and none on any other, which is the
 * right trade for the audit's headline -- the screen that announced the
 * problem offered nothing to do about it, and the cure was seventeen
 * interactions away in a screen nobody was told to open.
 *
 * Renders nothing at all until the report says there is a lock it knows how
 * to clear. A button that appears and then fails is worse than no button:
 * the Policy dialog is where a lock Alder does not recognise gets explained,
 * and it says so in words.
 */
export function EntryUnlockButton({ dn, readOnly }: { dn: string; readOnly: boolean }) {
  const report = useQuery<PolicyReport, ApiFailure>({
    queryKey: ["policy", dn],
    // The same key the dialog uses, so opening it afterwards is free and one
    // invalidation refreshes both.
    enabled: !readOnly,
    retry: false,
    queryFn: async () => unwrap(await api.GET("/policy", { params: { query: { dn } } })),
  });
  const unlock = report.data?.unlock;
  if (readOnly || !unlock) return null;
  return <UnlockAction dn={dn} unlock={unlock} compact />;
}

/**
 * Clear the lock, through the same plan and the same review as every other
 * write.
 *
 * The change itself is the server's: the report carries it, derived from the
 * attribute the report already had to read in order to say the account is
 * locked. Nothing here builds LDIF, which is the rule -- one code path builds
 * what gets sent, and what the operator confirms is rendered from it.
 */
function UnlockAction({
  dn,
  unlock,
  compact,
}: {
  dn: string;
  unlock: NonNullable<PolicyReport["unlock"]>;
  /** In the header, where there is room for the button and not the sentence. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => setOpen(true)}
          title={
            compact ? safeText(`${unlock.why} — ${unlock.attributes.join(", ")}`) : undefined
          }
        >
          <LockOpen />
          {compact ? "Unlock" : "Unlock this account"}
        </Button>
        {compact ? null : (
          <span className="text-xs text-destructive/80">
            {safeText(unlock.why)} — {safeText(unlock.attributes.join(", "))}
          </span>
        )}
      </div>
      <ChangeDialog
        change={unlock.change}
        open={open}
        onOpenChange={setOpen}
        title="Unlock this account"
        onApplied={() => {
          // The lock is what this dialog is about, so the dialog has to be
          // wrong the moment it is gone.
          void queryClient.invalidateQueries({ queryKey: ["policy", dn] });
          void queryClient.invalidateQueries({ queryKey: ["entry"] });
        }}
      />
    </>
  );
}

export type LockStep =
  | { kind: "closed" }
  | { kind: "reading" }
  | { kind: "review"; change: ChangeRequest; why: string; attributes: string[] }
  | { kind: "explain"; report: PolicyReport }
  | { kind: "failed"; error: ApiFailure };

/**
 * Lock (disable) an account: the counterpart of the unlock, for an
 * administrator who needs an account to stop binding now -- somebody has
 * left, a credential leaked.
 *
 * The change is the server's, carried on the same policy report the unlock
 * comes from, because which attribute locks depends on the server and, on the
 * ppolicy overlay, on the policy in force: the overlay ignores
 * pwdAccountLockedTime where no policy with pwdLockout TRUE applies, and a
 * lock that does not lock is worse than none, since the badge would then say
 * the account was locked. Where there is no change to offer, the report says
 * why and this says it in words.
 *
 * Read when chosen rather than on every account opened: the row costs nothing
 * until somebody picks it. The change is captured at that moment, so the
 * report refreshing after the apply -- which it must, to show the badge --
 * does not pull the reviewed change out from under the dialog.
 */
/** What choosing "Lock account" leads to, given the report. */
export function lockStepFrom(report: PolicyReport): LockStep {
  return report.lock
    ? { kind: "review", change: report.lock.change, why: report.lock.why, attributes: report.lock.attributes }
    : { kind: "explain", report };
}

/** The server's reason as a sentence: it arrives as a clause, lower case and unstopped. */
export function sentence(clause: string): string {
  const t = clause.trim();
  if (t === "") return "";
  const capital = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** Why there is no lock to review: already locked, or the server's reason. */
export function NoLockNote({ report }: { report: PolicyReport }) {
  if (report.state.locked) {
    return (
      <p className="text-sm">This account is already locked. The Unlock button beside the badge clears it.</p>
    );
  }
  return (
    <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-tint-foreground">
      <p className="font-medium">Alder offers no lock for this account.</p>
      <p className="text-xs">
        {sentence(safeText(report.lockUnavailable)) ||
          "The server publishes no attribute Alder knows would make it refuse a bind."}
      </p>
      {/policy applies to|pwdLockout/.test(report.lockUnavailable ?? "") ? (
        <p className="text-xs">
          To make a lock hold, give the account a password policy with pwdLockout TRUE first (its
          pwdPolicySubentry attribute, in the editor), then lock it.
        </p>
      ) : null}
    </div>
  );
}

export function LockAccountButton({ dn }: { dn: string }) {
  const [step, setStep] = useState<LockStep>({ kind: "closed" });
  const queryClient = useQueryClient();

  const start = async () => {
    setStep({ kind: "reading" });
    try {
      const report = await queryClient.fetchQuery<PolicyReport, ApiFailure>({
        queryKey: ["policy", dn],
        staleTime: 0,
        retry: false,
        queryFn: async () => unwrap(await api.GET("/policy", { params: { query: { dn } } })),
      });
      setStep(lockStepFrom(report));
    } catch (error) {
      setStep({ kind: "failed", error: error as ApiFailure });
    }
  };
  const close = () => setStep({ kind: "closed" });

  return (
    <>
      <ActionTrigger
        icon={<Lock />}
        onSelect={() => void start()}
        title="Disable this account so the server refuses every bind as it, until it is unlocked"
      >
        Lock account
      </ActionTrigger>

      <Dialog
        open={step.kind === "reading" || step.kind === "explain" || step.kind === "failed"}
        onOpenChange={(o) => !o && close()}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Lock this account</DialogTitle>
            <DialogDescription>
              <span className="font-dn">{safeText(dn)}</span>
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {step.kind === "reading" ? (
              <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Reading which attribute would lock this account on this server.
              </p>
            ) : null}
            {step.kind === "failed" ? (
              <ErrorNote title="The account's policy could not be read" error={step.error} />
            ) : null}
            {step.kind === "explain" ? <NoLockNote report={step.report} /> : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ChangeDialog
        change={step.kind === "review" ? step.change : null}
        open={step.kind === "review"}
        onOpenChange={(o) => !o && close()}
        title="Lock this account"
        aside={
          step.kind === "review" ? (
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-tint-foreground">
              This {safeText(step.why)}. It sets {safeText(step.attributes.join(", "))}.
            </p>
          ) : null
        }
        onApplied={() => {
          void queryClient.invalidateQueries({ queryKey: ["policy", dn] });
          void queryClient.invalidateQueries({ queryKey: ["entry"] });
        }}
      />
    </>
  );
}
