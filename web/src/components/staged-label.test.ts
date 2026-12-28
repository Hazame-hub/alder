import { describe, expect, it } from "vitest";
import { stagedLabel } from "./change-dialog";

describe("the label a change staged from the review dialog gets", () => {
  it("writes a delete as Delete <DN>, with or without a plan summary", () => {
    const change = { dn: "ou=bulk,dc=alder,dc=test", type: "delete" as const };
    expect(stagedLabel(change, "delete ou=bulk,dc=alder,dc=test")).toBe("Delete ou=bulk,dc=alder,dc=test");
    expect(stagedLabel(change, undefined, "ou=bulk,dc=alder,dc=test")).toBe("Delete ou=bulk,dc=alder,dc=test");
  });

  it("keeps the plan's summary for anything else", () => {
    const change = { dn: "uid=a,dc=x", type: "modify" as const, mods: [] };
    expect(stagedLabel(change, "modify uid=a,dc=x (1 change)")).toBe("modify uid=a,dc=x (1 change)");
  });
});
