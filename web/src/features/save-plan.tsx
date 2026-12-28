import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { FileDown, Loader2 } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeRequest, Plan } from "@/lib/api";
import { buildSavedPlan } from "@/lib/save-plan";
import type { SavePlanDeps } from "@/lib/save-plan";
import { Button } from "@/components/ui/button";

/**
 * "Save plan" in the changeset review: the checked plan, as the file
 * `alder plan --output` writes, for `alder apply --plan` or "Load plan" to
 * apply later, whole or not at all, through any Alder.
 *
 * Nothing is kept by Alder; the file is the browser's download. The entries
 * the plan touches are read again to write the expectations, and the saved
 * changes are planned once more, so a file is offered only when it applies
 * and says what the review showed.
 */
const deps: SavePlanDeps = {
  readEntry: async (dn, operational) => {
    const res = await api.GET("/entry", { params: { query: { dn, includeOperational: operational } } });
    if (res.response.status === 404) return null;
    return unwrap(res);
  },
  attributeNames: async () => {
    const schema = unwrap(await api.GET("/schema"));
    const names = new Map<string, string>();
    for (const at of schema.attributeTypes ?? []) {
      for (const n of [at.name, at.oid, ...(at.names ?? [])]) {
        if (n) names.set(n.toLowerCase(), at.name);
      }
    }
    return names;
  },
  plan: async (changes) => unwrap(await api.POST("/plan", { body: { changes, reconcile: false } })),
};

function fileName(now: Date) {
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return `alder-plan-${stamp}.json`;
}

export function SavePlanButton({ plan, staged }: { plan: Plan; staged: ChangeRequest[] }) {
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const [session, source] = await Promise.all([
        api.GET("/session").then(unwrap),
        api.GET("/source").then(unwrap),
      ]);
      const now = new Date();
      return {
        now,
        result: await buildSavedPlan(deps, { plan, staged, session, alderVersion: source.version, now }),
      };
    },
    onSuccess: ({ now, result }) => {
      if (!result.ok) {
        setNote({ ok: false, text: `Not saved. ${result.message}` });
        return;
      }
      const url = URL.createObjectURL(new Blob([result.text], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName(now);
      a.click();
      URL.revokeObjectURL(url);
      setNote({
        ok: true,
        text: `Saved ${result.count === 1 ? "1 change" : `${result.count} changes`}. Apply the file with alder apply --plan, or with Load plan here; it applies whole or not at all, and only while the directory still holds what it expects.`,
      });
    },
    onError: (e) => {
      const message = e instanceof ApiFailure ? e.message : String(e);
      setNote({ ok: false, text: `Not saved. ${message}` });
    },
  });

  return (
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <Button
        variant="outline"
        size="sm"
        disabled={save.isPending}
        onClick={() => {
          setNote(null);
          save.mutate();
        }}
      >
        {save.isPending ? <Loader2 className="animate-spin" /> : <FileDown />}
        Save plan
      </Button>
      <p
        role={note ? "status" : undefined}
        className={`text-xs ${note && !note.ok ? "text-warning-tint-foreground" : "text-muted-foreground"}`}
      >
        {note
          ? note.text
          : "Downloads this checked plan as a file to review and apply later, as alder plan --output does."}
      </p>
    </div>
  );
}
