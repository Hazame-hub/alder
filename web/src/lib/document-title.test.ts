import { describe, expect, it } from "vitest";
import { documentTitle } from "./document-title";

describe("documentTitle", () => {
  it("names the screen and the server", () => {
    expect(documentTitle("Schema", { host: "localhost", port: 10389 })).toBe(
      "Schema · localhost:10389 · Alder",
    );
  });

  it("leaves the server out when there is no connection", () => {
    expect(documentTitle("Connect", null)).toBe("Connect · Alder");
    expect(documentTitle("Connect", { host: "" })).toBe("Connect · Alder");
  });

  it("keeps a host without a port", () => {
    expect(documentTitle("Overview", { host: "ldap.example" })).toBe("Overview · ldap.example · Alder");
  });
});
