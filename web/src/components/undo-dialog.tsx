import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeRequest, RecoveryBundle } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { DownloadButton } from "@/components/ldif-block";
import { changeset } from "@/lib/changeset";
import { canNavigate, navigate } from "@/lib/navigate";
import { assessmentLine, bundleText, recoveryFilename } from "@/lib/recovery";
import { toast } from "@/lib/toast";
import { undo, useUndoRequest } from "@/lib/undo";

/**
 * Undo, as Alder does it: the bundle becomes its compensating changes, and
 * those go through the ordinary review.
 *
 * One compensating change -- an edit, a delete or a rename of one entry, which
 * is what the "Change applied" toast follows -- opens straight in the change
 * dialog: the plan, the exact LDIF and Apply, one click from the toast. More
 * than one is staged in the changeset, which is checked as soon as it opens,
 * because ordering several changes is what the changeset is for.
 *
 * Nothing is written from here. Mounted once, beside the toasts.
 */
export function UndoHost() {
  const bundle = useUndoRequest();
  const [change, setChange] = useState<ChangeRequest | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const inspect = useMutation({
    mutationFn: async (b: RecoveryBundle) => unwrap(await api.POST("/recovery/inspect", { body: b })),
    onSuccess: (inspection) => {
      if (!inspection.originMatches) {
        setProblem("This bundle names another directory than this session's, so it is not offered here.");
        return;
      }
      if (inspection.changes.length === 0) {
        setProblem("Nothing in this change can be put back from the bundle.");
        return;
      }
      if (inspection.changes.length === 1) {
        setChange(inspection.changes[0] as ChangeRequest);
        return;
      }
      const outcome = changeset.addMany(
        inspection.changes.map((c) => ({ change: c, label: `Undo: ${c.type} ${c.dn}` })),
      );
      if (outcome.staged === 0) {
        setProblem(`The changeset has room for ${outcome.capacity} more changes, and the undo has ${outcome.refused}.`);
        return;
      }
      changeset.requestCheck();
      undo.clear();
      toast.show({
        title: "Undo staged in the changeset",
        description: "Its plan is checked there before anything is written.",
        tone: "info",
      });
      if (canNavigate()) navigate({ view: "changeset" });
    },
  });

  // A new request starts a new inspection; the mutation is stable.
  const { mutate, reset } = inspect;
  useEffect(() => {
    setChange(null);
    setProblem(null);
    reset();
    if (bundle) mutate(bundle);
  }, [bundle, mutate, reset]);

  const finish = () => {
    setChange(null);
    setProblem(null);
    reset();
    undo.clear();
  };

  if (!bundle) return null;

  const failed = inspect.error instanceof ApiFailure ? inspect.error : null;
  if (problem || failed) {
    return (
      <Dialog open onOpenChange={(o) => !o && finish()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>The undo could not be prepared</DialogTitle>
            <DialogDescription>{assessmentLine({ recoverability: bundle.recoverability, reasons: [] })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 px-5 py-4 text-sm">
            {problem ? <p>{problem}</p> : null}
            {failed ? <ErrorNote title="The bundle was not accepted" error={failed} /> : null}
            <BundleDownload bundle={bundle} />
          </div>
          <DialogFooter>
            <Button onClick={finish}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <ChangeDialog
      change={change}
      open={change !== null}
      onOpenChange={(o) => !o && finish()}
      title="Undo: review the compensating change"
      aside={<BundleDownload bundle={bundle} />}
    />
  );
}

function BundleDownload({ bundle }: { bundle: RecoveryBundle }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border p-2.5 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">
        {assessmentLine({
          recoverability: bundle.recoverability,
          reasons: bundle.steps.flatMap((s) => s.reasons ?? []),
        })}
        . Derived from the entry as it was just before the change. Alder keeps no copy.
      </span>
      <DownloadButton
        text={bundleText(bundle)}
        filename={recoveryFilename(bundle)}
        label="Download recovery bundle"
        mime="application/json"
      />
    </div>
  );
}
