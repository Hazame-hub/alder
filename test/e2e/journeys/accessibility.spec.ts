import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/**
 * An automated accessibility pass over every screen a person reaches.
 *
 * The same rule sets the manual audits used -- WCAG 2.0 A and AA, WCAG 2.1
 * AA, and axe's best practices -- run by axe-core in the real browser, on the
 * real pages, against both directory servers. Any violation fails the
 * journey; every one found is printed, with the rule, its help link and the
 * elements it hit, so a failure says what to fix without opening a trace.
 *
 * It covers what a screen-by-screen audit would: the connection form, each
 * destination, an entry with its More menu open, and the review dialog of a
 * change. Each is checked once it has settled, so a loading placeholder is
 * not what gets judged.
 */

const tags = ["wcag2a", "wcag2aa", "wcag21aa", "best-practice"];

/** Every destination, by its view name and the heading the screen carries. */
const screens: [view: string, heading: string][] = [
  ["overview", "Overview"],
  ["browse", "Directory"],
  ["users", "Users"],
  ["groups", "Groups"],
  ["organizationalUnits", "Organizational units"],
  ["search", "Search"],
  ["schema", "Schema"],
  ["changeset", "Changeset"],
  ["import", "Import"],
  ["snapshots", "Snapshots & drift"],
  ["packages", "Packages"],
  ["preflight", "Preflight"],
];

type Finding = { where: string; report: string };

/** Waits until nothing on the page says it is still loading. */
async function settle(page: Page): Promise<void> {
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
  // Screens and dialogs fade in. Judged halfway through, every colour is a
  // blend with the background and fails contrast for a reason no person
  // would ever see, so wait for every running animation to finish.
  await page.evaluate(async () => {
    await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)));
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
}

async function audit(page: Page, where: string, findings: Finding[]): Promise<void> {
  await settle(page);
  const { violations } = await new AxeBuilder({ page }).withTags(tags).analyze();
  for (const v of violations) {
    const nodes = v.nodes
      .map((n) => `      ${n.target.join(" ")}\n        ${n.failureSummary?.replace(/\n/g, "\n        ") ?? ""}`)
      .join("\n");
    findings.push({
      where,
      report: `  [${v.impact ?? "?"}] ${v.id}: ${v.help}\n    ${v.helpUrl}\n${nodes}`,
    });
  }
}

test("accessibility: every screen passes axe (WCAG 2.1 AA and best practices)", async ({ alder, disposable, server }) => {
  // Fifteen pages analysed, on a shared runner.
  test.setTimeout(240_000);
  const { page } = alder;
  // Screens fade in, and one that mounts after settle() looked (389 DS's
  // schema arrives later than OpenLDAP's) was judged mid-fade: a contrast
  // failure no person sees. With reduced motion the app draws no fade at all.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const findings: Finding[] = [];

  // The connection form, before anyone has connected.
  await page.goto("/");
  await expect(page.getByLabel("Directory host", { exact: true })).toBeVisible();
  await audit(page, "connect screen", findings);

  await alder.connect();

  for (const [view, heading] of screens) {
    await page.goto(`/?view=${view}`);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeAttached();
    await audit(page, `${heading} (view=${view})`, findings);
  }

  // An entry, with the More menu open over it.
  await alder.openEntry(disposable.dn);
  await audit(page, "entry page", findings);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByRole("menu", { name: "More" })).toBeVisible();
  await audit(page, "entry page, More menu open", findings);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "More" })).toBeHidden();

  // The review dialog of a change. Nothing is applied.
  const dialog = await alder.reviewEdit("description", "before", `axe ${disposable.token}`);
  await expect(dialog).toBeVisible();
  await audit(page, "change review dialog", findings);

  // Printed whole, rather than left to an object diff that escapes every
  // newline in it.
  const report = findings.map((f) => `${f.where}\n${f.report}`).join("\n\n");
  if (findings.length > 0) console.log(`\naxe violations on ${server.name}:\n\n${report}\n`);
  expect(findings.length, `axe found violations on ${findings.length} page(s); they are listed above`).toBe(0);
});
