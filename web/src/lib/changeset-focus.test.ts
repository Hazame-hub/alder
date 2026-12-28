import { describe, expect, it } from "vitest";
import { focusAfterMove, focusAfterRemove } from "./changeset-focus";

describe("focusAfterMove", () => {
  it("keeps the pressed arrow while it stays enabled", () => {
    expect(focusAfterMove("a", 0, 1, 3)).toEqual({
      target: { kind: "row", id: "a", control: "later" },
      announce: "Moved to position 2 of 3",
    });
  });

  it("moves to the other arrow when the row reaches the bottom", () => {
    expect(focusAfterMove("a", 0, 1, 2)?.target).toEqual({ kind: "row", id: "a", control: "earlier" });
    expect(focusAfterMove("a", 0, 1, 2)?.announce).toBe("Moved to position 2 of 2");
  });

  it("moves to the other arrow when the row reaches the top", () => {
    expect(focusAfterMove("b", 1, -1, 3)?.target).toEqual({ kind: "row", id: "b", control: "later" });
  });

  it("ignores a move off either end", () => {
    expect(focusAfterMove("a", 0, -1, 3)).toBeNull();
    expect(focusAfterMove("a", 2, 1, 3)).toBeNull();
  });
});

describe("focusAfterRemove", () => {
  it("focuses the next row's Remove", () => {
    expect(focusAfterRemove(["a", "b", "c"], 0)).toEqual({
      target: { kind: "row", id: "b", control: "remove" },
      announce: "Removed; 2 changes left",
    });
  });

  it("falls back to the previous row", () => {
    expect(focusAfterRemove(["a", "b"], 1)).toEqual({
      target: { kind: "row", id: "a", control: "remove" },
      announce: "Removed; 1 change left",
    });
  });

  it("falls back to the heading when the list empties", () => {
    expect(focusAfterRemove(["a"], 0)).toEqual({
      target: { kind: "heading" },
      announce: "Removed; the changeset is empty",
    });
  });
});
