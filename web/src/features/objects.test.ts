import { describe, expect, it } from "vitest";
import type { SearchResultEntry } from "@/lib/api";
import { membersColumn, withMemberCount } from "./objects";

// The Groups page's member count: every membership value counted, and the
// values themselves dropped so the filter box matches names, not members.

const row = (dn: string, attrs: Record<string, string[]>): SearchResultEntry =>
  ({
    dn,
    attributes: Object.entries(attrs).map(([name, values]) => ({
      name,
      kind: { name, kind: "string", known: true },
      values: values.map((text) => ({ text })),
    })),
  }) as SearchResultEntry;

describe("withMemberCount", () => {
  it("counts member, uniqueMember and memberUid, and drops them", () => {
    const [g] = withMemberCount([
      row("cn=g,dc=x", { cn: ["g"], member: ["uid=a,dc=x", "uid=b,dc=x"], memberUid: ["a"] }),
    ]);
    const names = (g?.attributes ?? []).map((a) => a.name);
    expect(names).toEqual(["cn", membersColumn.attribute]);
    expect(g?.attributes?.find((a) => a.name === membersColumn.attribute)?.values).toEqual([{ text: "3" }]);
  });

  it("says 0 for a group with no members", () => {
    const [g] = withMemberCount([row("cn=empty,dc=x", { cn: ["empty"] })]);
    expect(g?.attributes?.find((a) => a.name === membersColumn.attribute)?.values).toEqual([{ text: "0" }]);
  });
});
