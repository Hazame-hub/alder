import { describe, expect, it } from "vitest";
import type { SearchResponse } from "@/lib/api";
import { joinPages } from "@/lib/search-pages";
import { nextPageSize } from "@/lib/search-limit";
import { windowRange } from "@/components/entry-table";

const page = (dns: string[], more: boolean, extra: Partial<SearchResponse> = {}): SearchResponse => ({
  entries: dns.map((dn) => ({ dn })),
  truncated: more,
  cookie: more ? "c" + dns.length : undefined,
  ...extra,
});

describe("a continued search", () => {
  it("appends the pages in order and takes the last page's truncation", () => {
    const joined = joinPages([
      page(["a", "b"], true, { command: "ldapsearch …", took: "3ms" }),
      page(["c"], false, { took: "2ms" }),
    ]);
    expect(joined.entries.map((e) => e.dn)).toEqual(["a", "b", "c"]);
    expect(joined.truncated).toBe(false);
    expect(joined.cookie).toBeUndefined();
    expect(joined.command).toBe("ldapsearch …");
    // One page's time is not the whole search's.
    expect(joined.took).toBeUndefined();
  });

  it("keeps a DN that came back on two pages once", () => {
    const joined = joinPages([page(["a", "b"], true), page(["b", "c"], true)]);
    expect(joined.entries.map((e) => e.dn)).toEqual(["a", "b", "c"]);
    expect(joined.truncated).toBe(true);
    expect(joined.cookie).toBe("c2");
  });

  it("asks for as many again, at least a hundred, up to the ceiling", () => {
    expect(nextPageSize(100)).toBe(100);
    expect(nextPageSize(30)).toBe(100);
    expect(nextPageSize(1600)).toBe(1600);
    expect(nextPageSize(9_000)).toBe(1_000);
    expect(nextPageSize(10_000)).toBe(0);
  });
});

describe("the rows a long table renders", () => {
  it("renders the rows in view and a margin, not all of them", () => {
    const r = windowRange(5_000, 500, 50, 3_000);
    expect(r.start).toBeLessThanOrEqual(100);
    expect(r.end).toBeGreaterThanOrEqual(110);
    expect(r.end - r.start).toBeLessThan(60);
  });

  it("starts at the top before anything has been measured", () => {
    expect(windowRange(0, 0, 50, 3_000)).toEqual({ start: 0, end: 31 });
  });

  it("never runs past either end", () => {
    expect(windowRange(1e9, 500, 50, 40)).toEqual({ start: 25, end: 40 });
    expect(windowRange(-20, 500, 50, 5)).toEqual({ start: 0, end: 5 });
  });
});
