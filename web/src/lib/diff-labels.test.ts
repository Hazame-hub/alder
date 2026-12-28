import { describe, expect, it } from "vitest";
import { blockedText, unknownText } from "@/lib/diff-labels";

describe("diff codes as words", () => {
  it("says why no change is offered in a sentence", () => {
    expect(blockedText("server_defined")).toContain("server defines this itself");
    expect(unknownText("search_limit_reached")).toContain("limit");
  });

  it("falls back to the code, readably, for one this build does not know", () => {
    expect(blockedText("some_new_reason")).toBe("some new reason");
  });
});
