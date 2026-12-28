import { describe, expect, it } from "vitest";
import { defaultLimit, maxLimit, nextLimit, parseLimit } from "./search-limit";

describe("the Limit box", () => {
  it("reads a number in range", () => {
    expect(parseLimit("250")).toBe(250);
    expect(parseLimit(" 1 ")).toBe(1);
    expect(parseLimit(String(maxLimit))).toBe(maxLimit);
  });

  it("calls empty, zero, too big and non-numbers unusable rather than guessing", () => {
    for (const t of ["", "  ", "0", "10001", "-5", "1e3", "12.5", "abc"]) {
      expect(parseLimit(t), t).toBeNull();
    }
  });
});

describe("loading more", () => {
  it("doubles, by at least the default, up to the ceiling", () => {
    expect(nextLimit(defaultLimit)).toBe(200);
    expect(nextLimit(10)).toBe(110);
    expect(nextLimit(3000)).toBe(6000);
    expect(nextLimit(8000)).toBe(maxLimit);
    expect(nextLimit(maxLimit)).toBe(maxLimit);
  });
});
