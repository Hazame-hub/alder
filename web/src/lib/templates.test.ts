import { describe, expect, it } from "vitest";
import { addedValue, allocationLine, busiestParent, newLabel, templatesFor, inSentence } from "./templates";
import type { EntryTemplate } from "./api";

const tpl = (name: string, view: string) =>
  ({ name, view, title: name, rdn: "cn", objectClasses: [], fields: [], attributes: [], allocates: [], source: "built-in", usable: true }) as EntryTemplate;

describe("templates", () => {
  it("offers a view's own templates", () => {
    expect(templatesFor([tpl("a", "users"), tpl("b", "groups")], "groups").map((t) => t.name)).toEqual(["b"]);
    expect(templatesFor(undefined, "users")).toEqual([]);
  });

  it("names the button after the view", () => {
    expect(newLabel("users")).toBe("New user");
    expect(newLabel("groups")).toBe("New group");
  });

  it("says where an allocated number came from", () => {
    expect(
      allocationLine({
        allocated: [
          { attribute: "uidNumber", value: 10301, highestInUse: 10300, scanned: 300, bases: [] },
          { attribute: "gidNumber", value: 10000, scanned: 0, bases: [] },
        ],
      }),
    ).toBe("uidNumber 10301, the next free after 10300; gidNumber 10000, the first of its range (none in use)");
  });
});

describe("where a new entry is suggested", () => {
  it("is the parent holding the most of the view's entries", () => {
    expect(
      busiestParent([
        "uid=a,ou=People,dc=x",
        "uid=b,ou=people,dc=x",
        "uid=admin,dc=x",
        "uid=c,ou=contractors,dc=x",
      ]),
    ).toBe("ou=People,dc=x");
  });

  it("goes to the parent seen first on a tie, and is null for nothing", () => {
    expect(busiestParent(["cn=a,ou=one,dc=x", "cn=b,ou=two,dc=x"])).toBe("ou=one,dc=x");
    expect(busiestParent([])).toBeNull();
  });
});

describe("addedValue", () => {
  it("reads an attribute of an add, case-insensitively", () => {
    const change = {
      dn: "uid=a,dc=x",
      type: "add" as const,
      attributes: [{ name: "uid", values: [{ text: "a" }] }],
    };
    expect(addedValue(change, "UID")).toBe("a");
    expect(addedValue(change, "mail")).toBeNull();
  });
});

describe("inSentence", () => {
  it("lower-cases a title after New, but not an acronym", () => {
    expect(inSentence("User")).toBe("user");
    expect(inSentence("POSIX group")).toBe("POSIX group");
    expect(inSentence("Group of names")).toBe("group of names");
  });
});
