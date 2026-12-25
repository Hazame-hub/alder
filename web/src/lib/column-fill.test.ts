import { describe, expect, it } from "vitest";
import { filledColumns } from "./column-fill";
import type { ObjectViewColumn, SearchResultEntry } from "@/lib/api";

const col = (attribute: string): ObjectViewColumn => ({ attribute, label: attribute }) as ObjectViewColumn;
const row = (dn: string, attrs: Record<string, string>): SearchResultEntry => ({
  dn,
  attributes: Object.entries(attrs).map(([name, text]) => ({
    name,
    kind: { name, kind: "string", known: true },
    values: [{ text, size: text.length }],
  })),
});

describe("filledColumns", () => {
  const columns = [col("cn"), col("description"), col("gidNumber")];

  it("leaves out a suggested column empty on most rows", () => {
    const rows = [
      row("cn=a", { cn: "a", description: "x" }),
      row("cn=b", { cn: "b", description: "y" }),
      row("cn=c", { cn: "c", gidNumber: "10" }),
    ];
    expect(filledColumns(columns, rows).map((c) => c.attribute)).toEqual(["cn", "description"]);
  });

  it("keeps a column filled on half the rows, and always the first", () => {
    const rows = [row("cn=a", { gidNumber: "1" }), row("cn=b", { gidNumber: "2", description: "d" })];
    expect(filledColumns(columns, rows).map((c) => c.attribute)).toEqual(["cn", "description", "gidNumber"]);
  });

  it("shows every suggestion while nothing is loaded", () => {
    expect(filledColumns(columns, undefined)).toBe(columns);
    expect(filledColumns(columns, [])).toBe(columns);
  });
});
