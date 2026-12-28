import { describe, expect, it } from "vitest";
import type { EntryView } from "@/lib/api";
import { joinGroup, joinGroupAs, looksLikeMember, memberships } from "./member-of";

function entry(dn: string, attrs: Record<string, string[]>, membershipAttributes?: string[]): EntryView {
  return {
    dn,
    attributes: Object.entries(attrs).map(([name, values]) => ({
      name,
      values: values.map((text) => ({ text })),
      kind: { name, kind: "string", known: true },
    })),
    membershipAttributes,
  } as unknown as EntryView;
}

const alice = entry("uid=alice,ou=people,dc=x", { objectClass: ["inetOrgPerson"], uid: ["alice"] });

describe("joinGroup", () => {
  it("adds the DN to a groupOfNames", () => {
    const g = entry("cn=g,dc=x", { member: ["uid=bob,dc=x"] }, ["member"]);
    expect(joinGroup(alice, g)).toEqual({
      ok: true,
      attributes: ["member"],
      change: { dn: "cn=g,dc=x", type: "modify", mods: [{ op: "add", name: "member", values: [{ text: alice.dn }] }] },
    });
  });

  it("adds the login to a posixGroup", () => {
    const g = entry("cn=p,dc=x", { memberUid: ["bob"] }, ["memberUid"]);
    const got = joinGroup(alice, g);
    expect(got.ok && got.change.mods).toEqual([{ op: "add", name: "memberUid", values: [{ text: "alice" }] }]);
  });

  it("keeps an RFC 2307bis group's two lists in step", () => {
    const g = entry("cn=b,dc=x", { member: ["uid=bob,dc=x"], memberUid: ["bob"] }, ["member", "memberUid"]);
    const got = joinGroup(alice, g);
    expect(got.ok && got.attributes).toEqual(["member", "memberUid"]);
  });

  it("says so when the person is already there", () => {
    const g = entry("cn=g,dc=x", { member: ["UID=alice,ou=people,dc=x"] }, ["member"]);
    expect(joinGroup(alice, g)).toEqual({ ok: false, message: "Already a member of this group." });
  });
});

describe("looksLikeMember and memberships", () => {
  it("recognises a person and keeps only membership references", () => {
    expect(looksLikeMember(alice)).toBe(true);
    expect(looksLikeMember(entry("ou=x,dc=x", { objectClass: ["organizationalUnit"] }))).toBe(false);
    expect(
      memberships([
        { dn: "cn=a", attribute: "member", value: "x" },
        { dn: "cn=b", attribute: "owner", value: "x" },
        { dn: "cn=c", attribute: "memberUid", value: "x" },
      ]).map((r) => r.dn),
    ).toEqual(["cn=a", "cn=c"]);
  });
});

describe("joinGroupAs, for somebody the changeset has yet to create", () => {
  it("writes the DN or the login the add will give them", () => {
    const person = { dn: "uid=new,ou=people,dc=x", login: "new" };
    const g = entry("cn=g,dc=x", { member: ["uid=bob,dc=x"] }, ["member"]);
    const p = entry("cn=p,dc=x", { memberUid: ["bob"] }, ["memberUid"]);
    const join = joinGroupAs(person, g);
    expect(join.ok && join.change.mods).toEqual([{ op: "add", name: "member", values: [{ text: person.dn }] }]);
    const posix = joinGroupAs(person, p);
    expect(posix.ok && posix.change.mods).toEqual([{ op: "add", name: "memberUid", values: [{ text: "new" }] }]);
    expect(joinGroupAs({ dn: person.dn, login: null }, p).ok).toBe(false);
  });
});
