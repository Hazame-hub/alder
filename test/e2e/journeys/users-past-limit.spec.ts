import { expect, test } from "../support/fixtures";
import * as directory from "../support/directory";
import { suffix } from "../support/servers";

/**
 * The Users list stops at 200 rows, and the seed holds 300 people. Once it
 * has stopped, the filter box asks the directory rather than narrowing the
 * page on screen -- so an account created after the list loaded, which is on
 * no page at all, is still found.
 */
test("users: the filter finds an account created after the list loaded", async ({ alder, server }, testInfo) => {
  const { page } = alder;
  const token = `${server.name}-${Date.now().toString(36)}${testInfo.workerIndex}`;
  const uid = `e2e-late-${token}`;
  const dn = `uid=${uid},ou=people,${suffix}`;

  try {
    await alder.connect();
    await page.goto("/?view=users");
    await expect(page.getByText("there are more than these", { exact: true })).toBeVisible();

    // Created behind the list's back, after its first page was read.
    directory.add(server, directory.personLdif(dn, uid, `Late Arrival ${token}`));
    await expect(page.getByText(uid, { exact: true })).toHaveCount(0);

    await page.getByRole("textbox", { name: "Filter these rows" }).fill(uid);
    await expect(page.getByText("found by the directory", { exact: true })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: uid })).toHaveCount(1);
  } finally {
    directory.remove(server, dn);
  }
});
