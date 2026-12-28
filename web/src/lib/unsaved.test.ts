import { afterEach, describe, expect, it } from "vitest";
import { changeset } from "./changeset";
import { guardChangesetOnUnload, leavesEntry } from "./unsaved";

describe("leavesEntry", () => {
  it("is leaving when the entry or the page changes", () => {
    expect(leavesEntry({ view: "browse", dn: "uid=a,dc=x" }, { view: "browse", dn: "uid=b,dc=x" })).toBe(true);
    expect(leavesEntry({ view: "browse", dn: "uid=a,dc=x" }, { view: "users" })).toBe(true);
  });

  it("is not leaving for the same entry, however its DN is cased", () => {
    expect(leavesEntry({ view: "browse", dn: "uid=a,dc=x" }, { view: "browse", dn: "UID=a,DC=x" })).toBe(false);
    expect(leavesEntry({ view: "browse", dn: "uid=a,dc=x" }, { view: "browse", dn: "uid=a,dc=x", edit: true })).toBe(false);
  });
});

describe("guardChangesetOnUnload", () => {
  afterEach(() => changeset.clear());

  // Node has no window; an EventTarget is all the guard needs.
  const target = new EventTarget();
  const fire = () => {
    const event = new Event("beforeunload", { cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("asks only while something is staged", () => {
    const uninstall = guardChangesetOnUnload(target);
    try {
      expect(fire()).toBe(false);
      changeset.add({ dn: "cn=x,dc=test", type: "delete" }, "delete x");
      expect(fire()).toBe(true);
    } finally {
      uninstall();
    }
    expect(fire()).toBe(false);
  });
});
