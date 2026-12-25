import { expect, test } from "../support/fixtures";
import * as directory from "../support/directory";
import { suffix } from "../support/servers";

/**
 * Deleting an account that a group still names. The review offers to remove
 * it from that group in the same changeset, so the delete does not leave a
 * member pointing at nothing; the changeset prepares a recovery bundle by
 * default; and once it is applied the directory holds neither the account
 * nor the dangling member.
 */
test("delete: also remove the account from the groups that name it", async ({ alder, server, read }, testInfo) => {
  const { page } = alder;
  const token = `${server.name}-${Date.now().toString(36)}${testInfo.workerIndex}`;
  const leaver = `uid=e2e-del-${token},ou=people,${suffix}`;
  const stayer = `uid=e2e-stay-${token},ou=people,${suffix}`;
  const group = `cn=e2e-del-${token},ou=groups,${suffix}`;

  directory.add(server, directory.personLdif(leaver, `e2e-del-${token}`, "Delete Journey"));
  directory.add(server, directory.personLdif(stayer, `e2e-stay-${token}`, "Delete Journey"));
  // Two members, so removing one leaves the group valid: groupOfNames
  // requires a member, and the review would rightly refuse to empty it.
  directory.add(
    server,
    [
      `dn: ${group}`,
      "objectClass: top",
      "objectClass: groupOfNames",
      `cn: e2e-del-${token}`,
      `member: ${leaver}`,
      `member: ${stayer}`,
      "",
    ].join("\n"),
  );

  try {
    await alder.connect();
    await alder.openEntry(leaver);
    await page.getByRole("button", { name: "Delete", exact: true }).click();

    const review = page.getByRole("dialog", { name: "Delete this entry" });
    await expect(review).toContainText("changetype: delete");
    const references = review.getByRole("region", { name: "References to this entry" });
    await expect(references).toContainText("1 entry still name");
    await expect(references).toContainText(`cn=e2e-del-${token}`);
    await references.getByRole("button", { name: /^Also remove from these 1 entr/ }).click();

    // Staged, and the changeset is where it lands. Nothing written yet.
    await expect(page.getByRole("heading", { name: "2 staged changes" })).toBeVisible();
    expect(read(leaver)).not.toBeNull();
    // A delete is what a bundle is for: ticked without asking.
    await expect(page.getByRole("checkbox", { name: "Prepare a recovery bundle" })).toBeChecked();

    const apply = page.getByRole("button", { name: /^Apply .* in order$/ });
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(page.getByText("All 2 changes applied.", { exact: true })).toBeVisible();

    // Verify, without asking Alder: the account is gone and nothing names it.
    expect(read(leaver)).toBeNull();
    const members = (read(group, ["member"])?.member ?? []).map((m) => m.toLowerCase());
    expect(members).toEqual([stayer.toLowerCase()]);
  } finally {
    directory.remove(server, group);
    directory.remove(server, leaver);
    directory.remove(server, stayer);
  }
});
