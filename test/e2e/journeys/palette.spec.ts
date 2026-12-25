import { expect, test } from "../support/fixtures";
import { suffix } from "../support/servers";

/**
 * The jump palette (Ctrl+K): a name finds the person and Enter opens them,
 * and a command opens what it names. Typing part of a seeded name is the
 * point -- nobody remembers a DN -- so this uses one of the 300 seeded
 * employees, whose name is unique in the seed.
 */
test("palette: Ctrl+K finds a person by name and runs New user", async ({ alder }) => {
  const { page } = alder;
  await alder.connect();

  const palette = page.getByRole("dialog", { name: "Jump to" });
  const box = palette.getByRole("combobox", { name: "Jump to an entry, a search or a command" });

  await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await expect(box).toBeFocused();

  await box.fill("Zach Kats");
  const hit = palette.getByRole("option", { name: /Zach Katsura/ });
  await expect(hit).toBeVisible();
  // Enter takes the highlighted row, which starts as the best match.
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page.getByRole("heading", { level: 2, name: "uid=user0285", exact: true })).toBeVisible();
  await expect(page.getByText(`uid=user0285,ou=people,${suffix}`, { exact: true }).first()).toBeVisible();

  // A command: "new user" lands on the template dialog.
  await page.keyboard.press("Control+k");
  await expect(box).toBeFocused();
  await box.fill("new user");
  const command = palette.getByRole("option", { name: /New user/ });
  await expect(command).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  const create = page.getByRole("dialog", { name: /^New user/ });
  await expect(create).toBeVisible();
  // Opening the dialog writes nothing; closing it leaves nothing behind.
  await page.keyboard.press("Escape");
  await expect(create).toBeHidden();
});
