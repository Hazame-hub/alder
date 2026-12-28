import type { components } from "@/lib/api.gen";

export type DocumentSignature = components["schemas"]["DocumentSignature"];
export type DocumentSigner = components["schemas"]["DocumentSigner"];

/**
 * Showing what a document's signature amounted to.
 *
 * The server decided this; nothing here re-decides it. A document whose
 * signature did not match never reaches the interface at all -- the request is
 * refused -- so what is shown is one of three honest answers: nobody signed
 * this, someone we trust signed it, or someone signed it and we do not know
 * who.
 */

export type SignatureLook = { label: string; variant: "success" | "outline" | "warning"; title: string };

export const SIGNATURE_LOOK: Record<DocumentSignature["status"], SignatureLook> = {
  unsigned: {
    label: "unsigned",
    variant: "outline",
    title: "The document carries no signature. Its checksum still shows it was not corrupted.",
  },
  verified: {
    label: "signed",
    variant: "success",
    title: "Signed by a key this server was told to trust.",
  },
  untrusted: {
    label: "signed, key not trusted",
    variant: "warning",
    title:
      "The signature is intact and the key is not one this server was told to trust, so who signed it is not established.",
  },
  invalid: {
    label: "signature does not match",
    variant: "warning",
    title: "The signature does not match the document. A document like this is refused rather than read.",
  },
};

/** Who signed, in one line: the label they gave, else the key; when; and what was not checked. */
export function signerLine(signer: DocumentSigner): string {
  const who = signer.signer?.trim() || shortKey(signer.keyId);
  const when = signer.signedAt ? ` on ${readableSignedAt(signer.signedAt)}` : "";
  return `${who}${when}${signerCaveat(signer)}`;
}

/**
 * What a signer's line cannot vouch for. A key the server does not trust was
 * not checked at all; a trusted version 1 signature was checked over the
 * document only, so the label and the time beside it are the file's word.
 */
export function signerCaveat(signer: DocumentSigner): string {
  if (!signer.trusted) return " (key not trusted)";
  if (signer.metadataSigned === false) return " (label and time not signed)";
  return "";
}

/**
 * An RFC 3339 time as a person reads it, in UTC so two people comparing a
 * file see the same words. Text that is not a time is shown as it came.
 */
export function readableSignedAt(value: string): string {
  const t = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(t)) return value;
  const d = new Date(t);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

/** The first and last of a key id, which is what a person compares by eye. */
export function shortKey(keyId: string): string {
  return keyId.length > 16 ? `${keyId.slice(0, 8)}…${keyId.slice(-8)}` : keyId;
}

/** Whether a signature is worth showing at all: an unsigned document is ordinary. */
export function worthShowing(signature?: DocumentSignature): signature is DocumentSignature {
  return !!signature && signature.status !== "unsigned";
}

/**
 * A document the server was not given, unwrapped by hand: a signed envelope
 * carries the document it signed as `payload`, and what the file is, is what
 * the payload is. Verification is the server's; this only reads the shape,
 * to name the file before it is sent.
 */
export function unwrapEnvelope(document: unknown): { payload: unknown; signatures: number } | null {
  if (!document || typeof document !== "object" || Array.isArray(document)) return null;
  const d = document as Record<string, unknown>;
  if (d.format !== "alder-signed" || !("payload" in d)) return null;
  return { payload: d.payload, signatures: Array.isArray(d.signatures) ? d.signatures.length : 0 };
}
