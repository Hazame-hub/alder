import { describe, expect, it } from "vitest";
import { revealing, treeKeyMove, type TreeKeyItem } from "./tree";

const DN = "uid=alice,ou=people,dc=alder,dc=test";

describe("revealing a selected entry in the tree", () => {
  it("expands every ancestor, and not the entry itself", () => {
    const out = revealing(new Set(), DN);
    expect([...out].sort()).toEqual([
      "dc=test",
      "dc=alder,dc=test",
      "ou=people,dc=alder,dc=test",
    ].sort());
    expect(out.has(DN)).toBe(false);
  });

  it("keeps what was already expanded", () => {
    const out = revealing(new Set(["ou=groups,dc=alder,dc=test"]), DN);
    expect(out.has("ou=groups,dc=alder,dc=test")).toBe(true);
    expect(out.has("ou=people,dc=alder,dc=test")).toBe(true);
  });

  it("returns the very same set when there is nothing to add", () => {
    // Identity, not equality. A new Set here is a new state value, and the
    // whole tree re-renders to arrive where it already was.
    const already = revealing(new Set(), DN);
    expect(revealing(already, DN)).toBe(already);
  });

  it("still returns a new set when it does add something", () => {
    const empty = new Set<string>();
    expect(revealing(empty, DN)).not.toBe(empty);
  });
});

// dc=test (open) > dc=alder (open) > [ou=groups (closed), ou=people (open) > uid=alice, uid=bob], ou=zeta (leaf)
const visible: TreeKeyItem[] = [
  { level: 1, expanded: true, label: "test" },
  { level: 2, expanded: true, label: "alder" },
  { level: 3, expanded: false, label: "groups" },
  { level: 3, expanded: true, label: "people" },
  { level: 4, label: "alice" },
  { level: 4, label: "bob" },
  { level: 3, label: "zeta" },
];

describe("moving through the tree from the keyboard", () => {
  it("steps up and down, and stops at either end", () => {
    expect(treeKeyMove("ArrowDown", 0, visible)).toEqual({ kind: "focus", index: 1 });
    expect(treeKeyMove("ArrowUp", 1, visible)).toEqual({ kind: "focus", index: 0 });
    expect(treeKeyMove("ArrowUp", 0, visible)).toBeNull();
    expect(treeKeyMove("ArrowDown", 6, visible)).toBeNull();
  });

  it("jumps to the first and last visible item", () => {
    expect(treeKeyMove("Home", 4, visible)).toEqual({ kind: "focus", index: 0 });
    expect(treeKeyMove("End", 0, visible)).toEqual({ kind: "focus", index: 6 });
  });

  it("opens a closed node with Right, then steps into an open one", () => {
    expect(treeKeyMove("ArrowRight", 2, visible)).toEqual({ kind: "toggle", index: 2 });
    expect(treeKeyMove("ArrowRight", 3, visible)).toEqual({ kind: "focus", index: 4 });
    // A leaf has nowhere to go.
    expect(treeKeyMove("ArrowRight", 4, visible)).toBeNull();
  });

  it("closes an open node with Left, and otherwise steps out to the parent", () => {
    expect(treeKeyMove("ArrowLeft", 3, visible)).toEqual({ kind: "toggle", index: 3 });
    expect(treeKeyMove("ArrowLeft", 5, visible)).toEqual({ kind: "focus", index: 3 });
    expect(treeKeyMove("ArrowLeft", 6, visible)).toEqual({ kind: "focus", index: 1 });
    expect(treeKeyMove("ArrowLeft", 2, visible)).toEqual({ kind: "focus", index: 1 });
  });

  it("opens the entry on Enter and Space", () => {
    expect(treeKeyMove("Enter", 4, visible)).toEqual({ kind: "open", index: 4 });
    expect(treeKeyMove(" ", 4, visible)).toEqual({ kind: "open", index: 4 });
  });

  it("finds the next item by its first letter, wrapping round", () => {
    expect(treeKeyMove("b", 0, visible)).toEqual({ kind: "focus", index: 5 });
    expect(treeKeyMove("A", 4, visible)).toEqual({ kind: "focus", index: 1 });
    expect(treeKeyMove("q", 0, visible)).toBeNull();
  });

  it("leaves every other key to the browser", () => {
    expect(treeKeyMove("Tab", 0, visible)).toBeNull();
    expect(treeKeyMove("Escape", 0, visible)).toBeNull();
  });
});
