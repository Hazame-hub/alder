import { describe, expect, it, vi } from "vitest";
import type { SearchResultEntry } from "@/lib/api";
import { hitLabel, matchCommands, paletteCommands, type PaletteContext } from "./palette";

// The palette is a jump box first: a name finds entries, and a few words find
// a command. What is offered depends on where you are, and a DN or a filter
// is never mistaken for a command.

const actions = () => ({ onView: vi.fn(), onNewEntry: vi.fn(), onToggleTheme: vi.fn() });
const at = (over: Partial<PaletteContext> = {}): PaletteContext => ({
  view: "overview",
  dn: null,
  readOnly: false,
  ...over,
});

describe("the palette's commands", () => {
  it("offers every other destination and the theme", () => {
    const labels = paletteCommands(at(), actions()).map((c) => c.label);
    expect(labels).toContain("Go to Schema");
    expect(labels).toContain("Go to Search");
    expect(labels).toContain("Toggle light and dark theme");
    // Not the page you are already on.
    expect(labels).not.toContain("Go to Overview");
  });

  it("offers a new entry only beside an open entry, and never read-only", () => {
    const dn = "ou=people,dc=alder,dc=test";
    const label = (c: PaletteContext) => paletteCommands(c, actions()).map((x) => x.label);
    expect(label(at({ view: "browse", dn }))).toContain("New entry under ou=people");
    expect(label(at({ view: "browse", dn, readOnly: true })).some((l) => l.startsWith("New entry"))).toBe(false);
    expect(label(at({ view: "search", dn })).some((l) => l.startsWith("New entry"))).toBe(false);
  });

  it("runs what it says", () => {
    const a = actions();
    const commands = paletteCommands(at({ view: "browse", dn: "dc=alder,dc=test" }), a);
    commands.find((c) => c.label === "Go to Schema")?.run();
    expect(a.onView).toHaveBeenCalledWith("schema");
    commands.find((c) => c.id === "theme")?.run();
    expect(a.onToggleTheme).toHaveBeenCalled();
    commands.find((c) => c.id === "new-entry")?.run();
    expect(a.onNewEntry).toHaveBeenCalled();
  });
});

describe("matching commands to what was typed", () => {
  const commands = paletteCommands(at(), actions());
  const labels = (t: string) => matchCommands(t, commands).map((c) => c.label);

  it("lists everything for an empty box", () => {
    expect(labels("")).toHaveLength(commands.length);
  });

  it("matches word prefixes, in any order, and keywords", () => {
    expect(labels("sch")).toEqual(["Go to Schema"]);
    expect(labels("go sea")).toEqual(["Go to Search"]);
    expect(labels("dark")).toEqual(["Toggle light and dark theme"]);
    expect(labels("snap")).toEqual(["Go to Snapshots & drift"]);
  });

  it("does not match the middle of a word", () => {
    expect(labels("hema")).toEqual([]);
  });

  it("never treats a DN or a filter as a command", () => {
    expect(labels("ou=groups")).toEqual([]);
    expect(labels("(objectClass=*)")).toEqual([]);
  });
});

// Only the fields the label reads; the rest of an attribute's shape is
// schema detail the palette never looks at.
const entry = (dn: string, attrs: Record<string, string>): SearchResultEntry =>
  ({
    dn,
    rdn: dn.split(",")[0],
    attributes: Object.entries(attrs).map(([name, v]) => ({ name, values: [{ text: v }] })),
  }) as unknown as SearchResultEntry;

describe("what a hit is called", () => {
  it("prefers the display name, with the RDN and parent as context", () => {
    expect(
      hitLabel(entry("uid=bob,ou=people,dc=alder,dc=test", { displayName: "Bob Adler", cn: "Bob" })),
    ).toEqual({ title: "Bob Adler", context: "uid=bob, ou=people,dc=alder,dc=test" });
  });

  it("names an OU by its ou, and does not repeat a bare RDN as its own context", () => {
    expect(hitLabel(entry("ou=platform,dc=alder,dc=test", { ou: "platform" }))).toEqual({
      title: "platform",
      context: "ou=platform, dc=alder,dc=test",
    });
    expect(hitLabel(entry("l=Paris,dc=alder,dc=test", {}))).toEqual({
      title: "l=Paris",
      context: "dc=alder,dc=test",
    });
  });

  it("falls back from cn to uid", () => {
    expect(hitLabel(entry("uid=x1,ou=p,dc=t", { uid: "x1" })).title).toBe("x1");
    expect(hitLabel(entry("uid=x1,ou=p,dc=t", { cn: "Ex One", uid: "x1" })).title).toBe("Ex One");
  });
});

describe("creating from the palette", () => {
  const withTemplates = (over: Partial<PaletteContext> = {}) =>
    at({ templateViews: ["users", "groups"], ...over });
  const fromTemplate = () => ({ ...actions(), onNewFromTemplate: vi.fn() });

  it("offers New user and New group where a template fits, first, and never read-only", () => {
    const labels = paletteCommands(withTemplates(), fromTemplate()).map((c) => c.label);
    expect(labels.slice(0, 2)).toEqual(["New user…", "New group…"]);
    expect(paletteCommands(withTemplates({ readOnly: true }), fromTemplate()).map((c) => c.label)).not.toContain(
      "New user…",
    );
    expect(paletteCommands(at({ templateViews: ["groups"] }), fromTemplate()).map((c) => c.label)).not.toContain(
      "New user…",
    );
  });

  it("answers 'new user' on a person's page with New user, not a child of that person", () => {
    const a = fromTemplate();
    const commands = paletteCommands(withTemplates({ view: "browse", dn: "uid=user0001,ou=people,dc=x" }), a);
    const matched = matchCommands("new user", commands);
    expect(matched.map((c) => c.label)).toEqual(["New user…"]);
    matched[0]?.run();
    expect(a.onNewFromTemplate).toHaveBeenCalledWith("users");
    // The new-entry command still answers to its own words.
    expect(matchCommands("new entry", commands).map((c) => c.id)).toContain("new-entry");
  });
});
