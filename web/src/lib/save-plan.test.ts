import { describe, expect, it } from "vitest";
import type { ChangeRequest, EntryView, Plan, PlanItem, SessionInfo } from "@/lib/api";
import { buildSavedPlan, rdnTypes } from "@/lib/save-plan";
import type { SavePlanDeps } from "@/lib/save-plan";
import { parseSavedPlan } from "@/lib/saved-plan";

const session = {
  connected: true,
  host: "ldap.example.test",
  port: 636,
  bindDn: "cn=admin,dc=example,dc=test",
} as SessionInfo;

const add: ChangeRequest = {
  dn: "uid=new,ou=people,dc=example,dc=test",
  type: "add",
  attributes: [{ name: "uid", values: [{ text: "new", size: 3 } as never] }],
};
const modify: ChangeRequest = {
  dn: "uid=a,ou=people,dc=example,dc=test",
  type: "modify",
  mods: [{ op: "replace", name: "commonName", values: [{ text: "Ada" }] }],
};
const del: ChangeRequest = { dn: "uid=gone,ou=people,dc=example,dc=test", type: "delete" };
const rename: ChangeRequest = {
  dn: "uid=old,ou=people,dc=example,dc=test",
  type: "modrdn",
  newRdn: "uid=renamed",
  deleteOldRdn: true,
};

function item(index: number, change: ChangeRequest, action: PlanItem["action"], extra: Partial<PlanItem> = {}): PlanItem {
  return {
    index,
    dn: change.dn,
    action,
    exists: action !== "add",
    record: change,
    baseline: `token-${index}`,
    ...extra,
  } as PlanItem;
}

function planOf(...items: PlanItem[]): Plan {
  return {
    counts: { examined: items.length, add: 0, modify: 0, delete: 0, unchanged: 2, conflict: 0, invalid: 0 },
    items,
  } as unknown as Plan;
}

const entries: Record<string, EntryView> = {
  [modify.dn]: {
    dn: modify.dn,
    attributes: [
      { name: "cn", values: [{ text: "Ada L", size: 5 }] },
      { name: "sn", values: [{ text: "L" }] },
    ],
  } as unknown as EntryView,
  [del.dn]: {
    dn: del.dn,
    attributes: [
      { name: "uid", values: [{ text: "gone" }] },
      { name: "userPassword", values: [], withheld: true },
    ],
  } as unknown as EntryView,
  [rename.dn]: {
    dn: rename.dn,
    attributes: [
      { name: "uid", values: [{ text: "old" }] },
      { name: "entryUUID", values: [{ text: "1111-2222" }] },
    ],
  } as unknown as EntryView,
};

function deps(fresh?: (changes: ChangeRequest[]) => Plan): SavePlanDeps & { planned: ChangeRequest[][] } {
  const planned: ChangeRequest[][] = [];
  return {
    planned,
    readEntry: async (dn) => entries[dn] ?? null,
    attributeNames: async () =>
      new Map([
        ["cn", "cn"],
        ["commonname", "cn"],
        ["2.5.4.3", "cn"],
      ]),
    plan: async (changes) => {
      planned.push(changes);
      if (fresh) return fresh(changes);
      const action = (c: ChangeRequest): PlanItem["action"] =>
        c.type === "modrdn" ? "rename" : (c.type as PlanItem["action"]);
      return planOf(
        ...changes.map((c, i) =>
          item(i, c, action(c), c.type === "modrdn" ? { subordinates: { count: 0, truncated: false } as never } : {}),
        ),
      );
    },
  };
}

const shown = planOf(
  item(0, add, "add"),
  item(1, modify, "modify"),
  item(2, del, "delete"),
  item(3, rename, "rename", { subordinates: { count: 0, truncated: false } as never }),
);

describe("saving a checked plan", () => {
  it("writes the file alder plan --output writes, and Load plan reads it back", async () => {
    const d = deps();
    const result = await buildSavedPlan(d, {
      plan: shown,
      staged: [add, modify, del, rename],
      session,
      alderVersion: "1.50.0",
      now: new Date("2026-12-28T10:11:12.345Z"),
    });
    if (!result.ok) throw new Error(result.message);
    const f = result.file;
    expect(f.createdAt).toBe("2026-12-28T10:11:12Z");
    expect(f.environment).toEqual({ host: "ldap.example.test:636", bindDn: "cn=admin,dc=example,dc=test" });
    expect(f.input.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(f.unchanged).toBe(2);
    const [a, m, x, r] = f.changes as [ChangeRequest, ChangeRequest, ChangeRequest, ChangeRequest];
    expect(a.expect).toBeUndefined();
    expect(a.baseline).toBeUndefined();
    expect(a.attributes?.[0]?.values).toEqual([{ text: "new" }]);
    // The attribute is expected by the name the entry returns it under.
    expect(m.expect).toEqual({ attributes: [{ name: "cn", values: [{ text: "Ada L" }] }] });
    expect(x.expect).toEqual({ attributes: [{ name: "uid", values: [{ text: "gone" }] }], exhaustive: true });
    expect(r.expect).toEqual({
      attributes: [
        { name: "entryUUID", values: [{ text: "1111-2222" }] },
        { name: "uid", values: [{ text: "old" }] },
      ],
      subordinates: 0,
    });
    // Planned once more, exactly as saved, before it was offered.
    expect(d.planned).toEqual([f.changes]);

    const reading = parseSavedPlan(result.text);
    expect(reading.ok).toBe(true);
  });

  it("saves nothing when a change does not apply as things stand", async () => {
    const result = await buildSavedPlan(deps(), {
      plan: planOf(item(0, add, "add"), { ...item(1, modify, "conflict"), record: undefined, baseline: undefined }),
      staged: [add, modify],
      session,
      alderVersion: "x",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/whole or not at all/);
  });

  it("saves nothing when the directory moved between the review and the save", async () => {
    const moved = deps((changes) =>
      planOf(...changes.map((c, i) => (i === 1 ? { ...item(i, c, "conflict"), record: undefined, baseline: undefined } : item(i, c, "add")))),
    );
    const result = await buildSavedPlan(moved, {
      plan: planOf(item(0, add, "add"), item(1, modify, "modify")),
      staged: [add, modify],
      session,
      alderVersion: "x",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/1 of 2 saved changes would apply/);
  });

  it("refuses a password change and a change that brings its own expectation", async () => {
    const pw: ChangeRequest = { dn: modify.dn, type: "setpassword", newPassword: "s3cret" };
    let result = await buildSavedPlan(deps(), {
      plan: planOf(item(0, pw, "set_password")),
      staged: [pw],
      session,
      alderVersion: "x",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/never holds a password/);

    const expecting = { ...modify, expect: { attributes: [] } };
    result = await buildSavedPlan(deps(), {
      plan: planOf(item(0, expecting, "modify")),
      staged: [expecting],
      session,
      alderVersion: "x",
    });
    expect(result.ok).toBe(false);
  });

  it("refuses a rename of an entry whose identity it cannot read", async () => {
    const anon: ChangeRequest = { ...rename, dn: "uid=noid,ou=people,dc=example,dc=test" };
    entries[anon.dn] = { dn: anon.dn, attributes: [{ name: "uid", values: [{ text: "noid" }] }] } as unknown as EntryView;
    const result = await buildSavedPlan(deps(), {
      plan: planOf(item(0, anon, "rename")),
      staged: [anon],
      session,
      alderVersion: "x",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/entryUUID or nsUniqueId/);
  });
});

describe("rdnTypes", () => {
  it("names each type of the first RDN, escapes and all", () => {
    expect(rdnTypes("cn=a\\,b+sn=c,ou=x")).toEqual(["cn", "sn"]);
    expect(rdnTypes("uid=a,dc=x")).toEqual(["uid"]);
  });
});
