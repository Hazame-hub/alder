import { expect, test } from "../support/fixtures";
import * as directory from "../support/directory";
import { suffix } from "../support/servers";

/**
 * Locking an account is only worth offering if the server then refuses a
 * bind as it, so the journey asks the server, with its own ldapwhoami.
 *
 * 389 DS locks with nsAccountLock. OpenLDAP's ppolicy overlay ignores
 * pwdAccountLockedTime unless a policy with pwdLockout TRUE applies, and the
 * harness sets no default policy, so the account is given the harness's
 * "default" policy (pwdLockout TRUE) by name first, as the dialog tells an
 * administrator to.
 */
test("lock: a locked account cannot bind, and Unlock gives it back", async ({ alder, server }, testInfo) => {
  const { page } = alder;
  const token = `${server.name}-${Date.now().toString(36)}${testInfo.workerIndex}`;
  const uid = `e2e-lock-${token}`;
  const dn = `uid=${uid},ou=people,${suffix}`;
  const password = `Lock-${token}-9x!`;
  directory.add(server, directory.personLdif(dn, uid, "Lock Journey", [`userPassword: ${password}`]));
  try {
    if (server.name === "openldap") {
      directory.modify(
        server,
        [`dn: ${dn}`, "changetype: modify", "replace: pwdPolicySubentry", `pwdPolicySubentry: cn=default,ou=policies,${suffix}`, ""].join("\n"),
      );
    }
    expect(directory.canBind(server, dn, password)).toBe(true);

    await alder.connect();
    await alder.openEntry(dn);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Lock account", exact: true }).click();

    const review = page.getByRole("dialog", { name: "Lock this account" });
    await expect(review).toContainText("changetype: modify");
    // Nothing is locked by reviewing it.
    expect(directory.canBind(server, dn, password)).toBe(true);
    await review.getByRole("button", { name: "Apply to the directory", exact: true }).click();
    await expect(review).toBeHidden();
    await expect(page.getByText("account locked", { exact: true })).toBeVisible();
    expect(directory.canBind(server, dn, password)).toBe(false);

    // The badge offers the cure.
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    const unlock = page.getByRole("dialog", { name: "Unlock this account" });
    await unlock.getByRole("button", { name: "Apply to the directory", exact: true }).click();
    await expect(unlock).toBeHidden();
    await expect(page.getByText("account locked", { exact: true })).toBeHidden();
    expect(directory.canBind(server, dn, password)).toBe(true);
  } finally {
    directory.remove(server, dn);
  }
});

test("lock: where no policy would enforce it, the dialog says why", async ({ alder, server, disposable }) => {
  // 389 DS always honours nsAccountLock, so there is nothing to explain.
  test.skip(server.name !== "openldap", "only OpenLDAP needs a policy for a lock to hold");
  const { page } = alder;
  await alder.connect();
  await alder.openEntry(disposable.dn);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Lock account", exact: true }).click();

  const explain = page.getByRole("dialog", { name: "Lock this account" });
  await expect(explain).toContainText("Alder offers no lock for this account.");
  await expect(explain).toContainText("pwdLockout TRUE");
  await explain.getByRole("button", { name: "Close", exact: true }).first().click();
  await expect(explain).toBeHidden();
});

/**
 * Generate fills both password fields with a password of the length asked
 * for, shown once to copy; the server then accepts a bind with it.
 */
test("password: Generate makes one of the requested length that binds", async ({ alder, server, disposable }) => {
  const { page } = alder;
  await alder.connect();
  await alder.openEntry(disposable.dn);
  await page.getByRole("button", { name: "Password", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "Set password" });
  await dialog.getByLabel("Length", { exact: true }).fill("27");
  await dialog.getByRole("button", { name: "Generate", exact: true }).click();
  const shown = dialog.getByTestId("generated-password").locator("code");
  await expect(shown).toHaveText(/^.{27}$/);
  const generated = (await shown.textContent()) ?? "";
  await expect(dialog.getByLabel("New password", { exact: true })).toHaveValue(generated);
  await expect(dialog.getByLabel("Confirm", { exact: true })).toHaveValue(generated);

  await dialog.getByRole("button", { name: "Review the change", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Set this password" });
  await review.getByRole("button", { name: "Apply to the directory", exact: true }).click();
  await expect(review).toBeHidden();

  expect(directory.canBind(server, disposable.dn, generated)).toBe(true);
  expect(directory.canBind(server, disposable.dn, `${generated}x`)).toBe(false);
});
