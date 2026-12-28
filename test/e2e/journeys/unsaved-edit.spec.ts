import { expect, test } from "../support/fixtures";

/**
 * Leaving an entry with edits nobody has reviewed asks first. "Keep editing"
 * stays with the edits as they were; "Stage in changeset and leave" keeps
 * them as a staged change, which the changeset then holds -- and nothing is
 * written to the directory by either.
 */
test("unsaved edits: leaving asks, Keep editing keeps them, staging keeps them in the changeset", async ({
  alder,
  disposable,
  read,
}) => {
  const { page } = alder;
  const value = `unsaved-${disposable.token}`;
  await alder.connect();
  await alder.openEntry(disposable.dn);

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const field = page.getByRole("textbox", { name: "description", exact: true });
  await field.fill(value);

  // Another node in the tree: by its row, since an item wraps its children.
  const tree = page.getByRole("tree", { name: "Directory tree" });
  const groups = tree.getByRole("treeitem", { name: `ou=groups`, exact: true }).locator(":scope > div").first();
  await groups.click();

  const guard = page.getByRole("dialog", { name: "Leave with unsaved edits?" });
  await expect(guard).toBeVisible();
  await expect(guard).toContainText("1 modification");
  // The safe choice has the focus.
  await expect(guard.getByRole("button", { name: "Keep editing" })).toBeFocused();
  await guard.getByRole("button", { name: "Keep editing" }).click();
  await expect(guard).toBeHidden();
  await expect(field).toHaveValue(value);
  await expect(page.getByRole("button", { name: "Review 1 change", exact: true })).toBeVisible();

  // Again, and this time stage the edit and go.
  await groups.click();
  await expect(guard).toBeVisible();
  await guard.getByRole("button", { name: "Stage in changeset and leave" }).click();
  await expect(guard).toBeHidden();
  await expect(page.getByRole("heading", { level: 2, name: "ou=groups", exact: true })).toBeVisible();
  // Nothing was written: staging is not applying.
  expect(read(disposable.dn, ["description"])?.description).toEqual(["before"]);

  await alder.openChangeset();
  await expect(page.getByRole("heading", { name: "1 staged change" })).toBeVisible();
  await expect(page.getByText(new RegExp(`Edit uid=e2e-${disposable.token}: 1 modification`))).toBeVisible();
});
