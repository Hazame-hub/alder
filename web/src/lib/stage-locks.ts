import type { components } from "./api.gen";
import type { ChangeRequest } from "./api";
import { stageChanges, type StageOutcome } from "./stage-deletes";

type PolicyReport = components["schemas"]["PolicyReport"];

/**
 * Lock (disable) the accounts selected in a table, as staged changes.
 *
 * The change for each account is the server's -- the `lock` on that account's
 * own policy report -- because which attribute locks depends on the server
 * and, on the ppolicy overlay, on the policy in force for that one account.
 * The browser builds no LDIF: it collects what the reports offer, stages it,
 * and the changeset plans every record again and shows the whole set as one
 * LDIF document before anything is sent.
 *
 * An account the report offers no lock for is left out and counted, with the
 * report's reason, so the operator is not told "5 staged" about 7 selected
 * and left to find out which two by hand.
 */

/** At most this many reports in flight, so a 200-row selection does not open 200 requests at once. */
const PARALLEL = 4;

export async function stageLocks(
  dns: string[],
  readReport: (dn: string) => Promise<PolicyReport>,
): Promise<StageOutcome> {
  const offered: { change: ChangeRequest; label: string }[] = [];
  const skipped = new Map<string, number>();
  const skip = (why: string) => skipped.set(why, (skipped.get(why) ?? 0) + 1);

  const results: (PolicyReport | null)[] = new Array<PolicyReport | null>(dns.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < dns.length) {
      const i = next++;
      try {
        results[i] = await readReport(dns[i] ?? "");
      } catch {
        results[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, dns.length) }, worker));

  // In the table's order, whatever order the answers came back in.
  results.forEach((report, i) => {
    if (report === null) return skip("the account's policy could not be read");
    if (report.state.locked) return skip("already locked");
    if (!report.lock) return skip(report.lockUnavailable || "the server offers no lock for it");
    offered.push({ change: report.lock.change, label: `Lock ${dns[i]}` });
  });

  const outcome = stageChanges(offered, {
    noun: "lock",
    nothing: dns.length === 0 ? "Nothing was selected." : "No lock was staged.",
  });
  if (skipped.size === 0) return outcome;
  const total = [...skipped.values()].reduce((a, b) => a + b, 0);
  const reasons = [...skipped.entries()].map(([why, n]) => `${why} (${n})`).join("; ");
  return {
    ...outcome,
    message: `${outcome.message} ${total} ${total === 1 ? "account was" : "accounts were"} left out: ${reasons}.`,
  };
}
