import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CHILD_PAGE, MoreChildrenRow, moreChildrenText, treeKeyMove, type TreeKeyItem } from "./tree";

// A container with more children than one page used to end in "more
// children than were listed" and nothing else. The row that replaces it is
// a tree item, so the keys reach it, and it says how to find one by name.

const row = (over: Partial<Parameters<typeof MoreChildrenRow>[0]> = {}) =>
  renderToStaticMarkup(
    <MoreChildrenRow
      level={3}
      shown={CHILD_PAGE}
      loading={false}
      tabStop={false}
      onFocus={vi.fn()}
      onShowMore={vi.fn()}
      {...over}
    />,
  );

const textOf = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the row after the last child listed", () => {
  it("is a tree item at the children's level, in the roving tab order", () => {
    const html = row();
    expect(html).toMatch(/role="treeitem"/);
    expect(html).toMatch(/aria-level="3"/);
    // Not a tab stop of its own: the tree has one, and arrows move it.
    expect(html).toMatch(/tabindex="-1"/);
    expect(row({ tabStop: true })).toMatch(/tabindex="0"/);
    // It is how the keyboard handler tells it from an entry.
    expect(html).toMatch(/data-more=""/);
    // The total is not known while there are pages left.
    expect(html).toMatch(/aria-setsize="-1"/);
  });

  it("names what it does and how many are shown, and points at the jump box", () => {
    const text = textOf(row({ shown: 1500 }));
    expect(text).toContain("Show more children");
    expect(text).toContain("1,500 shown");
    expect(text).toMatch(/Press (⌘K|Ctrl K) to find it by name/);
  });

  it("is named by its label and count, and described by the hint", () => {
    const html = row();
    const labelled = (/aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? "").split(" ");
    expect(labelled).toHaveLength(2);
    for (const id of labelled) expect(html).toContain(`id="${id}"`);
    const described = /aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(described && html.includes(`id="${described}"`)).toBe(true);
  });

  it("says it is loading while the next page is on its way", () => {
    const html = row({ loading: true });
    expect(textOf(html)).toContain("Loading more");
    expect(html).toMatch(/aria-busy="true"/);
    expect(row()).not.toMatch(/aria-busy/);
  });

  it("counts in the reader's digits", () => {
    expect(moreChildrenText(12000).detail).toBe("12,000 shown");
  });
});

describe("the keys on the row", () => {
  // Two children at level 2 and the row after them. The row has no name to
  // type-ahead to and nothing to expand, so it behaves as a leaf.
  const items: TreeKeyItem[] = [
    { level: 1, expanded: true, label: "people" },
    { level: 2, label: "alice" },
    { level: 2, label: "bob" },
    { level: 2, label: "" },
  ];

  it("is reached by Down and End, like any other item", () => {
    expect(treeKeyMove("ArrowDown", 2, items)).toEqual({ kind: "focus", index: 3 });
    expect(treeKeyMove("End", 0, items)).toEqual({ kind: "focus", index: 3 });
  });

  it("is activated by Enter and Space", () => {
    expect(treeKeyMove("Enter", 3, items)).toEqual({ kind: "open", index: 3 });
    expect(treeKeyMove(" ", 3, items)).toEqual({ kind: "open", index: 3 });
  });

  it("steps out to the parent on Left, and Right does nothing", () => {
    expect(treeKeyMove("ArrowLeft", 3, items)).toEqual({ kind: "focus", index: 0 });
    expect(treeKeyMove("ArrowRight", 3, items)).toBeNull();
  });

  it("is never a type-ahead match", () => {
    expect(treeKeyMove("s", 0, items)).toBeNull();
  });
});
