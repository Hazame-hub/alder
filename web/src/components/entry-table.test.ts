import { describe, expect, it } from "vitest";
import { rowStep } from "./entry-table";

// A results table is one tab stop; the arrows move between its rows.

describe("moving between table rows", () => {
  it("steps down and up, stopping at the ends", () => {
    expect(rowStep("ArrowDown", 0, 3)).toBe(1);
    expect(rowStep("ArrowDown", 2, 3)).toBeNull();
    expect(rowStep("ArrowUp", 1, 3)).toBe(0);
    expect(rowStep("ArrowUp", 0, 3)).toBeNull();
  });

  it("jumps to the first and last row", () => {
    expect(rowStep("Home", 5, 10)).toBe(0);
    expect(rowStep("End", 0, 10)).toBe(9);
  });

  it("leaves other keys, and a row it cannot place, alone", () => {
    expect(rowStep("ArrowLeft", 1, 3)).toBeNull();
    expect(rowStep("Enter", 1, 3)).toBeNull();
    expect(rowStep("ArrowDown", -1, 3)).toBeNull();
  });
});
