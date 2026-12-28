import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Minus, Plus } from "lucide-react";
import { api, ApiFailure, unwrap } from "@/lib/api";
import type { ChangeRequest, EntryView, ReferenceList, SessionInfo } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ChangeDialog, ErrorNote } from "@/components/change-dialog";
import { DnPicker } from "@/components/dn-picker";
import { removalOf } from "@/features/referenced-by";
import { groupFilter } from "@/features/group-members";
import { searchBaseFor } from "@/lib/access-subject";
import { joinGroup, looksLikeMember, memberships } from "@/lib/member-of";
import { rdnOf } from "@/lib/values";
import { safeText } from "@/lib/display";

/**
 * "Member of", on a person's page.
 *
 * The question asked most often about an account, answered where the account
 * is: the groups that name it, by `member`, `uniqueMember`, or a posixGroup's
 * `memberUid`. Adding and removing are modifications of the group, built here
 * and handed to the ordinary review, so the LDIF is shown before anything is
 * written and Add to changeset is there as everywhere else.
 *
 * It is the same search the Referenced by panel runs and shares its cache;
 * what it lists is a search's answer, so a group this bind may not read is not
 * among them.
 */
export function MemberOfSection({
  entry,
  readOnly,
  onNavigate,
}: {
  entry: EntryView;
  readOnly: boolean;
  onNavigate: (dn: string) => void;
}) {
  const queryClient = useQueryClient();
  const person = looksLikeMember(entry);
  const [picking, setPicking] = useState(false);
  const [change, setChange] = useState<{ request: ChangeRequest; title: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const references = useQuery<ReferenceList, ApiFailure>({
    queryKey: ["references", entry.dn],
    enabled: person,
    retry: false,
    queryFn: async () =>
      unwrap(await api.GET("/references", { params: { query: { dn: entry.dn, limit: 200 } } })),
  });

  const join = useMutation({
    mutationFn: async (groupDn: string) =>
      unwrap(await api.GET("/entry", { params: { query: { dn: groupDn, includeOperational: false } } })),
    onSuccess: (group) => {
      const plan = joinGroup(entry, group);
      if (!plan.ok) {
        setProblem(`${rdnOf(group.dn)}: ${plan.message}`);
        return;
      }
      setProblem(null);
      setChange({ request: plan.change, title: `Add to ${rdnOf(group.dn)}` });
    },
  });

  if (!person) return null;

  const session = queryClient.getQueryData<SessionInfo>(["session"]);
  const base = searchBaseFor(entry.dn, session?.capabilities?.namingContexts);
  const rows = memberships(references.data?.references ?? []);

  return (
    <section aria-labelledby="member-of-heading" className="mb-6">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3
          id="member-of-heading"
          className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
        >
          Member of
          {references.data ? <span className="ml-1.5 tabular-nums">({rows.length})</span> : null}
        </h3>
        {readOnly ? null : (
          <Button variant="outline" size="sm" onClick={() => setPicking(true)} disabled={join.isPending}>
            {join.isPending ? <Loader2 className="animate-spin" /> : <Plus />}
            Add to group
          </Button>
        )}
      </div>

      {references.isPending ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Looking for the groups that name this entry…
        </p>
      ) : null}
      {references.error ? <ErrorNote title="The groups could not be listed" error={references.error} /> : null}
      {problem ? (
        <p className="mb-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-tint-foreground">
          {safeText(problem)}
        </p>
      ) : null}
      {join.error instanceof ApiFailure ? (
        <ErrorNote title="The group could not be read" error={join.error} />
      ) : null}

      {references.data ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {rows.map((r) => (
            <li key={`${r.attribute}\u0000${r.dn}\u0000${r.value}`} className="flex items-center gap-2 px-3 py-1.5">
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left font-dn text-sm hover:underline"
                title={safeText(r.dn)}
                onClick={() => onNavigate(r.dn)}
              >
                {safeText(r.rdn ?? rdnOf(r.dn))}
              </button>
              <Badge variant="secondary" className="shrink-0 font-dn">
                {safeText(r.attribute)}
              </Badge>
              {readOnly ? null : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0 text-destructive"
                  aria-label={`Remove from ${r.rdn ?? rdnOf(r.dn)}`}
                  onClick={() =>
                    setChange({ request: removalOf(r), title: `Remove from ${rdnOf(r.dn)}` })
                  }
                >
                  <Minus />
                  Remove
                </Button>
              )}
            </li>
          ))}
          {rows.length === 0 ? (
            <li className="px-3 py-2.5 text-sm text-muted-foreground">
              No group this session can see names this entry.
            </li>
          ) : null}
          {references.data.truncated ? (
            <li className="px-3 py-2 text-xs text-warning-tint-foreground">
              The search stopped at its bound, so there may be more groups than these.
            </li>
          ) : null}
        </ul>
      ) : null}

      <DnPicker
        open={picking}
        onOpenChange={setPicking}
        baseDn={base}
        title="Add to which group?"
        suggestedFilter={groupFilter}
        restrictionLabel="groups"
        unavailable={(dn) =>
          rows.some((r) => r.dn.toLowerCase() === dn.toLowerCase()) ? "already a member" : null
        }
        onPick={(dn) => join.mutate(dn)}
      />
      <ChangeDialog
        change={change?.request ?? null}
        open={change !== null}
        onOpenChange={(open) => !open && setChange(null)}
        title={change?.title}
        onApplied={() => {
          setChange(null);
          void queryClient.invalidateQueries({ queryKey: ["references", entry.dn] });
        }}
        onStaged={() => setChange(null)}
      />
    </section>
  );
}
