import { expect, test } from "../support/fixtures";
import * as directory from "../support/directory";
import { suffix } from "../support/servers";

/**
 * Moving an entry from the rename dialog. The Parent field defaults to the
 * current container; changing it turns the change into a modrdn with a
 * newSuperior, shown in the review like any other change, and the directory
 * -- not Alder -- confirms the entry now lives under the new container.
 */
test("rename dialog: move an entry to another container", async ({ alder, server, read }, testInfo) => {
  const { page } = alder;
  const token = `${server.name}-${Date.now().toString(36)}${testInfo.workerIndex}`;
  const from = `ou=e2e-from-${token},${suffix}`;
  const to = `ou=e2e-to-${token},${suffix}`;
  const uid = `e2e-mv-${token}`;
  const before = `uid=${uid},${from}`;
  const after = `uid=${uid},${to}`;
  for (const [ou, name] of [[from, `e2e-from-${token}`], [to, `e2e-to-${token}`]]) {
    directory.add(server, [`dn: ${ou}`, "objectClass: organizationalUnit", `ou: ${name}`, ""].join("\n"));
  }
  directory.add(server, directory.personLdif(before, uid, "Move Journey"));
  try {
    await alder.connect();
    await alder.openEntry(before);

    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Rename or move" }).click();
    const dialog = page.getByRole("dialog", { name: "Rename or move" });
    await expect(dialog).toBeVisible();

    const parent = dialog.getByLabel("Parent", { exact: true });
    await expect(parent).toHaveValue(from);
    await parent.fill(to);
    await expect(dialog.getByText(/Moves the entry to/)).toBeVisible();
    await dialog.getByRole("button", { name: "Review the move" }).click();

    const review = page.getByRole("dialog", { name: "Move this entry" });
    await expect(review).toBeVisible();
    await expect(review).toContainText("changetype: modrdn");
    await expect(review).toContainText(`newsuperior: ${to}`);
    // Reviewing writes nothing.
    expect(read(before)).not.toBeNull();
    await review.getByRole("button", { name: "Apply to the directory", exact: true }).click();
    await expect(review).toBeHidden();

    expect(read(before)).toBeNull();
    expect(read(after)).not.toBeNull();
  } finally {
    directory.removeSubtree(server, from);
    directory.removeSubtree(server, to);
  }
});
