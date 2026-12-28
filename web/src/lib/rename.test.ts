import { describe, expect, it } from "vitest";
import { dnProblem, isAtOrBelow, normalDn, planRename, rdnProblem } from "./rename";
import { nameFilter } from "@/components/dn-picker";

// The rename dialog's parent box starts at the current parent. These pin what
// leaving it, changing it, and getting it wrong each produce.

const dn = "uid=alix,ou=people,dc=alder,dc=test";

describe("planRename", () => {
  it("renames in place, with no newSuperior, while the parent is the current one", () => {
    const p = planRename({ dn, newRdn: "uid=alix2", deleteOldRdn: true, parent: "ou=people,dc=alder,dc=test" });
    expect(p).toEqual({
      ok: true,
      moves: false,
      target: "uid=alix2,ou=people,dc=alder,dc=test",
      change: { dn, type: "modrdn", newRdn: "uid=alix2", deleteOldRdn: true },
    });
  });

  it("treats the current parent typed differently as no move", () => {
    const p = planRename({ dn, newRdn: "uid=alix2", deleteOldRdn: true, parent: "OU=People, DC=alder,dc=test" });
    expect(p.ok && p.moves).toBe(false);
    expect(p.ok && "newSuperior" in p.change).toBe(false);
  });

  it("moves with newSuperior when the parent changes, keeping the RDN", () => {
    const p = planRename({ dn, newRdn: "uid=alix", deleteOldRdn: true, parent: "ou=staff,dc=alder,dc=test" });
    if (!p.ok) throw new Error(p.message);
    expect(p.moves).toBe(true);
    expect(p.target).toBe("uid=alix,ou=staff,dc=alder,dc=test");
    expect(p.change).toMatchObject({ type: "modrdn", newRdn: "uid=alix", newSuperior: "ou=staff,dc=alder,dc=test" });
  });

  it("takes an empty parent box as the current parent", () => {
    const p = planRename({ dn, newRdn: "uid=other", deleteOldRdn: false, parent: "  " });
    expect(p.ok && p.moves).toBe(false);
  });

  it("refuses a move below the entry itself", () => {
    const ou = "ou=people,dc=alder,dc=test";
    for (const parent of [ou, "ou=sub,ou=people,dc=alder,dc=test"]) {
      const p = planRename({ dn: ou, newRdn: "ou=people", deleteOldRdn: true, parent });
      expect(p).toEqual({ ok: false, field: "parent", message: "An entry cannot be moved below itself." });
    }
  });

  it("names a malformed parent or RDN against its field", () => {
    expect(planRename({ dn, newRdn: "alix", deleteOldRdn: true, parent: "ou=people,dc=alder,dc=test" })).toMatchObject({
      ok: false,
      field: "rdn",
    });
    expect(planRename({ dn, newRdn: "uid=a", deleteOldRdn: true, parent: "people" })).toMatchObject({
      ok: false,
      field: "parent",
    });
    expect(planRename({ dn, newRdn: "uid=a,ou=x", deleteOldRdn: true, parent: "" })).toMatchObject({
      ok: false,
      field: "rdn",
      message: "One RDN only. To move the entry, change its parent below.",
    });
  });

  it("says nothing changes for the same name in the same place, but takes a change of case", () => {
    expect(planRename({ dn, newRdn: "uid=alix", deleteOldRdn: true, parent: "ou=people,dc=alder,dc=test" })).toMatchObject({
      ok: false,
      field: "rdn",
    });
    expect(planRename({ dn, newRdn: "uid=Alix", deleteOldRdn: true, parent: "ou=people,dc=alder,dc=test" }).ok).toBe(true);
  });
});

describe("DN checks", () => {
  it("accepts escaped separators, multi-valued RDNs and numeric OIDs", () => {
    expect(dnProblem("cn=a\\,b+uid=c,2.5.4.11=x,dc=test")).toBeNull();
    expect(rdnProblem("cn=a\\+b")).toBeNull();
  });

  it("rejects a component without a value, without an =, or with a lone backslash", () => {
    expect(dnProblem("ou=,dc=test")).toMatch(/no value/);
    expect(dnProblem("ou=a,,dc=test")).toMatch(/empty component/i);
    expect(rdnProblem("cn=a\\")).toMatch(/backslash/);
    expect(dnProblem("")).toBe("Give a DN.");
  });

  it("compares DNs ignoring case and spacing", () => {
    expect(normalDn("OU=People , dc=Alder")).toBe(normalDn("ou=people,dc=alder"));
    expect(isAtOrBelow("uid=x,ou=people,dc=a", "OU=People,dc=a")).toBe(true);
    expect(isAtOrBelow("ou=peoplex,dc=a", "ou=people,dc=a")).toBe(false);
  });
});

describe("the picker's name filter", () => {
  it("finds a container by its ou as well as a person by name", () => {
    expect(nameFilter("(objectClass=organizationalUnit)", "staff")).toBe(
      "(&(objectClass=organizationalUnit)(|(cn=*staff*)(uid=*staff*)(sn=*staff*)(mail=*staff*)(ou=*staff*)))",
    );
  });
});
