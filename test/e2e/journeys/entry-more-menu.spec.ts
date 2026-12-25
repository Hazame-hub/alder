import { expect, test } from "../support/fixtures";

/**
 * The entry page's "More" menu: the lenses and actions that do not earn a
 * place in the bar, each still owning its dialog. The menu keeps its rows
 * mounted while closed, so a dialog opened from one outlives the menu; the
 * journey opens one from it, and drives the menu by keyboard the way the
 * menu-button pattern says it works.
 */
test("entry page: the More menu opens a dialog and works from the keyboard", async ({ alder, disposable }) => {
  const { page } = alder;
  await alder.connect();
  await alder.openEntry(disposable.dn);

  const more = page.getByRole("button", { name: "More", exact: true });
  const menu = page.getByRole("menu", { name: "More" });
  await expect(menu).toBeHidden();

  // By pointer: open it, pick a lens, and the dialog it owns opens.
  await more.click();
  await expect(menu).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await menu.getByRole("menuitem", { name: "Access", exact: true }).click();
  await expect(menu).toBeHidden();
  const access = page.getByRole("dialog", { name: "Access control" });
  await expect(access).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(access).toBeHidden();
  // The dialog hands focus back to the button it was opened from.
  await expect(more).toBeFocused();

  // By keyboard: Down opens onto the first row, the arrows move, End jumps,
  // Escape closes and returns focus to the button.
  await page.keyboard.press("ArrowDown");
  await expect(menu).toBeVisible();
  const rows = menu.getByRole("menuitem");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.last()).toBeFocused();
  // Down from the last row wraps to the first.
  await page.keyboard.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute("aria-expanded", "false");

  // Enter on a row runs it, as a click would.
  await page.keyboard.press("Enter");
  await expect(rows.first()).toBeFocused();
  const compare = menu.getByRole("menuitem", { name: "Compare", exact: true });
  // A bounded walk to it, so a missing row fails here rather than spinning.
  for (let i = 0; i < 20 && !(await compare.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(compare).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Compare" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Compare" })).toBeHidden();

  // The LDIF tab beside the menu shows the entry as a content record.
  await page.getByRole("tab", { name: "LDIF", exact: true }).click();
  await expect(page.getByRole("tab", { name: "LDIF", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toContainText(`dn: ${disposable.dn}`);
  await expect(page.getByRole("tabpanel")).toContainText("description: before");
});
