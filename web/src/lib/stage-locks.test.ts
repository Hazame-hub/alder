import { beforeEach, describe, expect, it } from "vitest";
import type { components } from "./api.gen";
import { changeset } from "./changeset";
import { stageLocks } from "./stage-locks";

type PolicyReport = components["schemas"]["PolicyReport"];

const report = (dn: string, over: Partial<PolicyReport> = {}): PolicyReport =>
  ({
    dn,
    disclaimer: "",
    state: { locked: false, mustChange: false, attributes: [] },
    lock: {
      attributes: ["nsAccountLock"],
      why: "sets the administrative lock",
      change: { dn, type: "modify", mods: [{ op: "replace", name: "nsAccountLock", values: [{ text: "TRUE" }] }] },
    },
    ...over,
  }) as PolicyReport;

beforeEach(() => changeset.clear());

describe("stageLocks", () => {
  it("stages the change each account's own report offers, in the table's order", async () => {
    const dns = ["uid=a,dc=t", "uid=b,dc=t", "uid=c,dc=t"];
    const out = await stageLocks(dns, async (dn) => report(dn));
    expect(out).toMatchObject({ ok: true, staged: 3 });
    expect(changeset.all().map((i) => i.change.dn)).toEqual(dns);
    expect(changeset.all()[0]?.change.mods?.[0]).toMatchObject({ op: "replace", name: "nsAccountLock" });
  });

  it("leaves out what it cannot lock, and says why", async () => {
    const out = await stageLocks(["uid=a,dc=t", "uid=b,dc=t", "uid=c,dc=t", "uid=d,dc=t"], async (dn) => {
      if (dn.startsWith("uid=b")) return report(dn, { lock: undefined, lockUnavailable: "no policy applies" });
      if (dn.startsWith("uid=c")) return report(dn, { lock: undefined, state: { locked: true, mustChange: false, attributes: [] } });
      if (dn.startsWith("uid=d")) throw new Error("403");
      return report(dn);
    });
    expect(out.staged).toBe(1);
    expect(out.message).toContain("3 accounts were left out");
    expect(out.message).toContain("no policy applies (1)");
    expect(out.message).toContain("already locked (1)");
    expect(out.message).toContain("could not be read (1)");
  });

  it("stages nothing when no account can be locked", async () => {
    const out = await stageLocks(["uid=a,dc=t"], async (dn) => report(dn, { lock: undefined, lockUnavailable: "ppolicy is not loaded" }));
    expect(out.ok).toBe(false);
    expect(out.message).toContain("ppolicy is not loaded");
    expect(changeset.all()).toHaveLength(0);
  });
});
