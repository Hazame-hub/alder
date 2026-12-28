import { describe, expect, it } from "vitest";
import type { Reference } from "@/lib/api";
import { bulkDeleteCleanup, rdnParts, referenceCleanup, renamedDN } from "./reference-cleanup";

const alice = "uid=alice,ou=people,dc=x";
const refs: Reference[] = [
  { dn: "cn=admins,ou=groups,dc=x", attribute: "member", value: alice },
  { dn: "cn=admins,ou=groups,dc=x", attribute: "owner", value: "UID=alice,OU=people,DC=x" },
  { dn: "cn=staff,ou=groups,dc=x", attribute: "uniqueMember", value: `${alice}#'01'B` },
  { dn: "cn=devs,ou=groups,dc=x", attribute: "memberUid", value: "alice" },
  { dn: alice, attribute: "seeAlso", value: alice },
];

describe("referenceCleanup on a delete", () => {
  it("removes each stored value, one modification per referring entry", () => {
    const { updates } = referenceCleanup({ dn: alice, type: "delete" }, refs);
    expect(updates.map((u) => u.change)).toEqual([
      {
        dn: "cn=admins,ou=groups,dc=x",
        type: "modify",
        mods: [
          { op: "delete", name: "member", values: [{ text: alice }] },
          { op: "delete", name: "owner", values: [{ text: "UID=alice,OU=people,DC=x" }] },
        ],
      },
      {
        dn: "cn=staff,ou=groups,dc=x",
        type: "modify",
        mods: [{ op: "delete", name: "uniqueMember", values: [{ text: `${alice}#'01'B` }] }],
      },
      {
        dn: "cn=devs,ou=groups,dc=x",
        type: "modify",
        mods: [{ op: "delete", name: "memberUid", values: [{ text: "alice" }] }],
      },
    ]);
    expect(updates[0]?.label).toBe("Remove uid=alice from cn=admins");
  });

  it("does not offer a modify that would empty a required attribute", () => {
    const only: Reference = {
      dn: "cn=solo,ou=groups,dc=x",
      attribute: "member",
      value: alice,
      lastRequiredValue: true,
    };
    const { updates, blocked } = referenceCleanup({ dn: alice, type: "delete" }, [...refs, only]);
    expect(blocked).toEqual([only]);
    expect(updates.some((u) => u.change.dn === only.dn)).toBe(false);
  });

  it("still renames a last required value, which replaces it in one modify", () => {
    const only: Reference = {
      dn: "cn=solo,ou=groups,dc=x",
      attribute: "member",
      value: alice,
      lastRequiredValue: true,
    };
    const { updates, blocked } = referenceCleanup(
      { dn: alice, type: "modrdn", newRdn: "uid=alicia", deleteOldRdn: true },
      [only],
    );
    expect(blocked).toEqual([]);
    expect(updates).toHaveLength(1);
  });
});

describe("referenceCleanup on a rename", () => {
  it("points DN values at the new name and keeps a #uid suffix", () => {
    const { updates, unaffected } = referenceCleanup(
      { dn: alice, type: "modrdn", newRdn: "uid=alice2", deleteOldRdn: true },
      refs,
    );
    const staff = updates.find((u) => u.change.dn.startsWith("cn=staff"));
    expect(staff?.change.mods).toEqual([
      { op: "delete", name: "uniqueMember", values: [{ text: `${alice}#'01'B` }] },
      { op: "add", name: "uniqueMember", values: [{ text: "uid=alice2,ou=people,dc=x#'01'B" }] },
    ]);
    const devs = updates.find((u) => u.change.dn.startsWith("cn=devs"));
    expect(devs?.change.mods).toEqual([
      { op: "delete", name: "memberUid", values: [{ text: "alice" }] },
      { op: "add", name: "memberUid", values: [{ text: "alice2" }] },
    ]);
    expect(unaffected).toEqual([]);
  });

  it("leaves memberUid alone when only the parent changes", () => {
    const { updates, unaffected } = referenceCleanup(
      { dn: alice, type: "modrdn", newRdn: "uid=alice", deleteOldRdn: true, newSuperior: "ou=former,dc=x" },
      refs,
    );
    expect(unaffected.map((r) => r.attribute)).toEqual(["memberUid"]);
    expect(updates.find((u) => u.change.dn.startsWith("cn=admins"))?.change.mods?.[1]).toEqual({
      op: "add",
      name: "member",
      values: [{ text: "uid=alice,ou=former,dc=x" }],
    });
  });

  it("keeps the old login when the old RDN value is kept", () => {
    const { unaffected } = referenceCleanup(
      { dn: alice, type: "modrdn", newRdn: "uid=alice2", deleteOldRdn: false },
      refs,
    );
    expect(unaffected.map((r) => r.attribute)).toEqual(["memberUid"]);
  });
});

describe("rdnParts and renamedDN", () => {
  it("unescapes the value and refuses a multi-valued RDN", () => {
    expect(rdnParts("uid=a\\2cb")).toEqual({ attr: "uid", value: "a,b" });
    expect(rdnParts("cn=Smith\\, J")).toEqual({ attr: "cn", value: "Smith, J" });
    expect(rdnParts("cn=a+uid=b")).toBeNull();
  });

  it("puts the new RDN under the new parent, or the old one", () => {
    expect(renamedDN({ dn: alice, type: "modrdn", newRdn: "uid=b" })).toBe("uid=b,ou=people,dc=x");
    expect(renamedDN({ dn: alice, type: "modrdn", newRdn: "uid=b", newSuperior: "ou=y,dc=x" })).toBe("uid=b,ou=y,dc=x");
  });
});

describe("bulkDeleteCleanup", () => {
  const u1 = "uid=u1,ou=people,dc=x";
  const u2 = "uid=u2,ou=people,dc=x";
  const g = "cn=g,ou=groups,dc=x";
  const p = "cn=p,ou=groups,dc=x";
  const refs: Record<string, Reference[]> = {
    [u1]: [
      { dn: g, attribute: "member", value: u1 },
      { dn: p, attribute: "memberUid", value: "u1" },
    ],
    [u2]: [{ dn: g, attribute: "member", value: u2 }],
  };
  const del = (dn: string) => ({ dn, type: "delete" as const });

  it("removes every dangling value from one referrer in one modification", () => {
    const { updates, blocked } = bulkDeleteCleanup([del(u1), del(u2)], (dn) => refs[dn] ?? [], [del(u1), del(u2)]);
    expect(blocked).toEqual([]);
    expect(updates).toEqual([
      {
        change: { dn: g, type: "modify", mods: [{ op: "delete", name: "member", values: [{ text: u1 }, { text: u2 }] }] },
        label: "Remove uid=u1, uid=u2 from cn=g",
      },
      {
        change: { dn: p, type: "modify", mods: [{ op: "delete", name: "memberUid", values: [{ text: "u1" }] }] },
        label: "Remove uid=u1 from cn=p",
      },
    ]);
  });

  it("leaves out a referrer that is itself being deleted, and a value already removed", () => {
    const staged = [
      { dn: p, type: "modify" as const, mods: [{ op: "delete" as const, name: "memberuid", values: [{ text: "u1" }] }] },
      del(u1),
      del(g),
    ];
    const { updates } = bulkDeleteCleanup([del(u1)], (dn) => refs[dn] ?? [], staged);
    expect(updates).toEqual([]);
  });

  it("reports a last required value instead of removing it", () => {
    const only: Reference = { dn: g, attribute: "member", value: u2, lastRequiredValue: true };
    const { updates, blocked } = bulkDeleteCleanup([del(u2)], () => [only], [del(u2)]);
    expect(updates).toEqual([]);
    expect(blocked).toEqual([only]);
  });
});
