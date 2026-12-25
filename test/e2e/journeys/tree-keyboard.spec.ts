import { expect, test } from "../support/fixtures";
import * as directory from "../support/directory";
import { suffix } from "../support/servers";

/**
 * The directory tree by keyboard, and past its first page of children.
 *
 * A container of 510 children is more than one request lists (500), so the
 * tree ends the first page with a "Show more children" row. The journey
 * reaches the container with the arrow keys, opens a child with Enter, and
 * reads the next page by activating that row from the keyboard.
 */
test("tree: arrows expand, Enter opens, and Show more reads the next page", async ({ alder, server }, testInfo) => {
  test.setTimeout(120_000);
  const { page } = alder;
  const token = `${server.name}-${Date.now().toString(36)}${testInfo.workerIndex}`;
  const ouName = `e2e-tree-${token}`;
  const container = `ou=${ouName},${suffix}`;
  const names = Array.from({ length: 510 }, (_, i) => `n${String(i + 1).padStart(4, "0")}`);

  directory.add(
    server,
    [
      [`dn: ${container}`, "objectClass: top", "objectClass: organizationalUnit", `ou: ${ouName}`, ""].join("\n"),
      ...names.map((n) =>
        [`dn: ou=${n},${container}`, "objectClass: top", "objectClass: organizationalUnit", `ou: ${n}`, ""].join("\n"),
      ),
    ].join("\n"),
  );

  try {
    await alder.connect();
    await alder.openEntry(container);

    const tree = page.getByRole("tree", { name: "Directory tree" });
    const node = tree.getByRole("treeitem", { name: `ou=${ouName}`, exact: true });
    await expect(node).toHaveAttribute("aria-selected", "true");
    await expect(node).toHaveAttribute("aria-expanded", "false");

    // Into the tree, onto the container, and Right opens it.
    await node.focus();
    await page.keyboard.press("ArrowRight");
    await expect(node).toHaveAttribute("aria-expanded", "true");
    const children = node.getByRole("group").getByRole("treeitem");
    await expect(children.first()).toBeVisible();

    // Right again steps into the first child; Down moves to the next.
    await page.keyboard.press("ArrowRight");
    await expect(children.first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    const second = children.nth(1);
    await expect(second).toBeFocused();
    const secondName = (await second.getAttribute("data-dn")) ?? "";
    expect(secondName).toMatch(new RegExp(`^ou=n\\d{4},${container}$`, "i"));

    // Enter opens it, and the page follows.
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 2, name: secondName.split(",")[0], exact: true })).toBeVisible();
    await expect(second).toHaveAttribute("aria-selected", "true");

    // Left: back out to the container, which keeps its children open.
    await page.keyboard.press("ArrowLeft");
    await expect(node).toBeFocused();

    // The first page stops at 500, and says there is more.
    const more = tree.getByRole("treeitem", { name: /Show more children/ });
    await expect(more).toBeVisible();
    await expect(more).toContainText("500 shown");
    await expect(node.locator(":scope > [role=group] > [role=treeitem][data-dn]")).toHaveCount(500);

    // The row is a tree item like any other; on it, Enter reads the next page.
    await more.focus();
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(more).toBeHidden();
    await expect(node.locator(":scope > [role=group] > [role=treeitem][data-dn]")).toHaveCount(510);
    // Focus moves to the first child of the new page, not back to the top.
    await expect(node.locator(":scope > [role=group] > [role=treeitem][data-dn]").nth(500)).toBeFocused();
    // Every name is there once, whichever order the server listed them in.
    const listed = await node
      .locator(":scope > [role=group] > [role=treeitem][data-dn]")
      .evaluateAll((els) => els.map((el) => (el.getAttribute("data-label") ?? "").toLowerCase()));
    expect([...new Set(listed)].sort()).toEqual(names);
  } finally {
    directory.removeSubtree(server, container);
  }
});
