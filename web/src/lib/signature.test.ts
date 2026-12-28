import { describe, expect, it } from "vitest";
import { readableSignedAt, SIGNATURE_LOOK, shortKey, signerLine, unwrapEnvelope, worthShowing } from "./signature";

describe("what a signature is shown as", () => {
  it("keeps the three answers apart", () => {
    expect(SIGNATURE_LOOK.verified.variant).toBe("success");
    expect(SIGNATURE_LOOK.untrusted.variant).toBe("warning");
    expect(SIGNATURE_LOOK.unsigned.variant).toBe("outline");
    // Every label says what it means without a legend.
    expect(SIGNATURE_LOOK.untrusted.label).toContain("not trusted");
  });

  it("shows an unsigned document as ordinary rather than as a problem", () => {
    expect(worthShowing({ status: "unsigned" })).toBe(false);
    expect(worthShowing(undefined)).toBe(false);
    expect(worthShowing({ status: "verified" })).toBe(true);
  });

  it("names the signer, or the key when nobody gave a name", () => {
    expect(
      signerLine({ keyId: "a".repeat(64), signer: "alice", signedAt: "2026-09-23T10:00:00Z", trusted: true, metadataSigned: true }),
    ).toBe("alice on 23 Sep 2026, 10:00 UTC");
    const key = "abcdef0123456789abcdef";
    expect(signerLine({ keyId: key, trusted: false })).toBe(`${shortKey(key)} (key not trusted)`);
  });

  it("says when a checked signature does not cover its label and time", () => {
    // A version 1 signature: the document is signed, the label beside it is not.
    expect(signerLine({ keyId: "k", signer: "ci", trusted: true, metadataSigned: false })).toBe(
      "ci (label and time not signed)",
    );
  });

  it("reads a signing time as words, and leaves anything else alone", () => {
    expect(readableSignedAt("2026-12-01T08:05:00+01:00")).toBe("1 Dec 2026, 07:05 UTC");
    expect(readableSignedAt("yesterday")).toBe("yesterday");
  });

  it("reads the document inside a signed envelope", () => {
    expect(unwrapEnvelope({ format: "alder-signed", version: 2, payload: { format: "x" }, signatures: [{}, {}] })).toEqual({
      payload: { format: "x" },
      signatures: 2,
    });
    expect(unwrapEnvelope({ format: "alder-change-package" })).toBeNull();
  });

  it("shortens a key id to what a person can compare", () => {
    expect(shortKey("a".repeat(64))).toBe("aaaaaaaa…aaaaaaaa");
    expect(shortKey("short")).toBe("short");
  });
});
