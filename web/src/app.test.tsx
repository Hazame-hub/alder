import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionPill, JumpButton } from "./app";

// The header is where an audit went looking for a way to search and found
// nothing, then discovered Ctrl+K by guessing. What is checked here is that
// there is something to find.

function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const header = () => renderToStaticMarkup(<JumpButton onClick={() => {}} />);

describe("reaching the jump palette without knowing it exists", () => {
  it("offers something to click, worded as what it does", () => {
    expect(textOf(header())).toContain("Jump to");
  });

  it("prints the keystroke on it, so the second visit costs no click", () => {
    // Either spelling is correct; which one depends on the platform the
    // browser reports, and jumpShortcut has its own tests for that.
    expect(textOf(header())).toMatch(/⌘K|Ctrl K/);
  });

  it("renders it as a <kbd>, not as ordinary text", () => {
    expect(header()).toContain("<kbd");
  });
});

// The connection, in one pill: which server, as whom, and how safely.

describe("the connection pill", () => {
  const pill = (over: object) =>
    textOf(
      renderToStaticMarkup(
        <ConnectionPill
          info={{ connected: true, host: "ldap.example", port: 636, bindDn: "cn=admin", tls: "ldaps", verified: true, ...over }}
        />,
      ),
    );

  it("names the server and the bind DN", () => {
    expect(pill({})).toContain("ldap.example:636");
    expect(pill({})).toContain("cn=admin");
  });

  it("says unencrypted for plaintext, not unverified TLS", () => {
    expect(pill({ tls: "plaintext", verified: false })).toContain("unencrypted");
    expect(pill({ tls: "plaintext", verified: false })).not.toContain("unverified");
  });

  it("says when the certificate was not verified", () => {
    expect(pill({ verified: false })).toContain("unverified TLS");
  });

  it("says anonymous for an anonymous bind", () => {
    expect(pill({ bindDn: undefined })).toContain("anonymous");
  });
});
