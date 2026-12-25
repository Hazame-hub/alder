import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionMenu, ActionMenuGroup, ActionTrigger } from "./action-menu";

// The entry page's actions: a button where there is room for one, a row of
// the "More" menu otherwise. What matters is that the same component draws
// either, and that the menu is announced as a menu.

const trigger = (
  <ActionTrigger icon={<svg />} onSelect={() => {}}>
    Access
  </ActionTrigger>
);

describe("an action's trigger", () => {
  it("is an ordinary button in the bar", () => {
    const html = renderToStaticMarkup(trigger);
    expect(html).toContain("<button");
    expect(html).not.toContain('role="menuitem"');
  });

  it("is a menu row inside the menu, out of the tab order", () => {
    const html = renderToStaticMarkup(
      <ActionMenu>
        <ActionMenuGroup label="Look closer">{trigger}</ActionMenuGroup>
      </ActionMenu>,
    );
    expect(html).toContain('role="menuitem"');
    expect(html).toContain('tabindex="-1"');
  });
});

describe("the More menu", () => {
  const html = renderToStaticMarkup(
    <ActionMenu>
      <ActionMenuGroup label="Look closer">{trigger}</ActionMenuGroup>
    </ActionMenu>,
  );

  it("says it opens a menu, and that the menu is closed", () => {
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
  });

  it("keeps its rows mounted while closed, hidden, so their dialogs outlive it", () => {
    expect(html).toMatch(/role="menu"[^>]*hidden=""/);
    expect(html).toContain("Access");
  });

  it("points the button at the list it controls", () => {
    const controls = /aria-controls="([^"]+)"/.exec(html)?.[1];
    expect(controls).toBeTruthy();
    expect(html).toContain(`id="${controls}"`);
  });

  it("labels each group of rows", () => {
    expect(html).toMatch(/role="group" aria-labelledby="([^"]+)"/);
    expect(html).toContain("Look closer");
  });
});
