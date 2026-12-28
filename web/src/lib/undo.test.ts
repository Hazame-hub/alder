import { afterEach, describe, expect, it } from "vitest";
import type { RecoveryBundle } from "@/lib/api";
import { changeset } from "./changeset";
import { recoveryByDefault, undo } from "./undo";

describe("recoveryByDefault", () => {
  it("prepares a bundle for the changes people want back", () => {
    expect(recoveryByDefault("modify")).toBe(true);
    expect(recoveryByDefault("delete")).toBe(true);
    expect(recoveryByDefault("modrdn")).toBe(true);
  });

  it("leaves an add, and no change at all, to the checkbox", () => {
    expect(recoveryByDefault("add")).toBe(false);
    expect(recoveryByDefault(undefined)).toBe(false);
  });
});

describe("undo", () => {
  afterEach(() => undo.clear());

  it("holds one request until it is cleared", () => {
    const bundle = { recoverability: "exact", steps: [] } as unknown as RecoveryBundle;
    expect(undo.current()).toBeNull();
    undo.request(bundle);
    expect(undo.current()).toBe(bundle);
    undo.clear();
    expect(undo.current()).toBeNull();
  });
});

describe("changeset check on arrival", () => {
  it("is taken once", () => {
    expect(changeset.takeCheckRequest()).toBe(false);
    changeset.requestCheck();
    expect(changeset.takeCheckRequest()).toBe(true);
    expect(changeset.takeCheckRequest()).toBe(false);
  });
});
