import { expect, test } from "../support/fixtures";

/**
 * Undo from the "Change applied" confirmation. A single change applied with
 * its recovery bundle (the default for a modification) is one click from
 * being put back: Undo opens the compensating change in the same review,
 * and applying that review restores the value -- which the directory, not
 * Alder, confirms.
 */
test("undo: the Change applied toast puts the value back", async ({ alder, disposable, read }) => {
  const { page } = alder;
  const value = `undone-${disposable.token}`;
  await alder.connect();
  await alder.openEntry(disposable.dn);

  const review = await alder.reviewEdit("description", "before", value);
  // On by default for a modification: it is what makes Undo possible.
  await expect(review.getByRole("checkbox", { name: /Prepare a recovery bundle/ })).toBeChecked();
  await review.getByRole("button", { name: "Apply to the directory", exact: true }).click();
  await expect(review).toBeHidden();
  expect(read(disposable.dn, ["description"])?.description).toEqual([value]);

  const toast = page.getByRole("status").filter({ hasText: "Change applied" });
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "Undo", exact: true }).click();

  const undo = page.getByRole("dialog", { name: "Undo: review the compensating change" });
  await expect(undo).toBeVisible();
  await expect(undo).toContainText(`description: ${value}`);
  await expect(undo).toContainText("description: before");
  // Reviewing the undo writes nothing.
  expect(read(disposable.dn, ["description"])?.description).toEqual([value]);
  await undo.getByRole("button", { name: "Apply to the directory", exact: true }).click();
  await expect(undo).toBeHidden();

  expect(read(disposable.dn, ["description"])?.description).toEqual(["before"]);
  await expect(page.getByText("before", { exact: true })).toBeVisible();
});
