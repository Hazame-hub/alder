import type { AttributeKind, AttributeValue } from "./api";

/**
 * An attribute value crosses the wire as either text or base64, and the editor
 * has to work in one representation. These helpers are the only place that
 * conversion happens, so a binary value cannot be quietly turned into text by
 * some component that forgot to check.
 */

/** isBinary reports a value the UI must not offer a text box for. */
export function isBinary(v: AttributeValue): boolean {
  return v.base64 !== undefined;
}

/** displayText renders a value for reading. Binary values are described, not shown. */
export function displayText(v: AttributeValue): string {
  if (v.text !== undefined) return v.text;
  if (v.base64 !== undefined) return `«${formatBytes(v.size ?? 0)} of binary data»`;
  return "";
}

/** editableText returns the text of a value, or null when it cannot be edited as text. */
export function editableText(v: AttributeValue): string | null {
  return v.text ?? null;
}

export function textValue(text: string): AttributeValue {
  return { text, size: new TextEncoder().encode(text).length };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A JPEG or certificate value can be previewed. Nothing else binary can, and
 * guessing at a MIME type from bytes we did not inspect would be worse than
 * showing the size.
 */
export function imageDataUrl(v: AttributeValue, kind: AttributeKind): string | null {
  if (kind.kind !== "image" || v.base64 === undefined) return null;
  return `data:image/jpeg;base64,${v.base64}`;
}

/**
 * multiline reports a value the editor should give a textarea rather than a
 * single-line input, either because its syntax says so or because the value it
 * already holds contains a newline.
 */
export function multiline(kind: AttributeKind, values: AttributeValue[]): boolean {
  if (kind.kind === "text") return true;
  return values.some((v) => (v.text ?? "").includes("\n"));
}

/** inputType maps a schema kind onto an HTML input type. */
export function inputType(kind: AttributeKind): string {
  switch (kind.kind) {
    // Not "number". A number input is a spinner, and a mouse wheel passing
    // over a focused one changes it: a uidNumber went from 10301 to 10300
    // that way, seen only in the review's LDIF. The keyboard hint and the
    // pattern below are what an integer field needs from the browser.
    case "password":
      return "password";
    default:
      return "text";
  }
}

/**
 * inputHints are the attributes that make an integer box behave like one
 * without being a spinner: the numeric keyboard on a phone, and a pattern the
 * browser can flag. Nothing stops a value being typed: the schema check in the
 * review is what says whether it is an integer.
 */
export function inputHints(kind: AttributeKind): { inputMode?: "numeric"; pattern?: string } {
  return kind.kind === "integer" ? { inputMode: "numeric", pattern: "-?[0-9]*" } : {};
}

/**
 * A GeneralizedTime is "20260902071142Z", which nobody reads at a glance.
 * Rendering it as a local timestamp is the single most useful piece of
 * formatting in an entry viewer.
 */
export function formatGeneralizedTime(raw: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:[.,]\d+)?(Z|[+-]\d{2,4})?$/.exec(
    raw,
  );
  if (!m) return null;
  const [, y, mo, d, h, mi, s, zone] = m;
  let iso = `${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}`;
  if (zone === "Z" || zone === undefined) {
    iso += "Z";
  } else {
    const sign = zone.slice(0, 1);
    const digits = zone.slice(1);
    const hh = digits.slice(0, 2);
    const mm = digits.length > 2 ? digits.slice(2, 4) : "00";
    iso += `${sign}${hh}:${mm}`;
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * An RFC 3339 instant as a person reads it, for the times Alder itself wrote
 * into a document: when a snapshot was captured, when a bundle was made.
 * The raw string is returned when it cannot be parsed, because a timestamp
 * nobody can read still beats no timestamp.
 */
export function formatInstant(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** rdnOf returns the leftmost RDN of a DN string, respecting escaping. */
export function rdnOf(dn: string): string {
  return splitDN(dn)[0] ?? dn;
}

/** parentOf returns the DN one level up, or "" at the top. */
export function parentOf(dn: string): string {
  return splitDN(dn).slice(1).join(",");
}

/**
 * splitDN splits on unescaped commas.
 *
 * The server is the authority on DN syntax, and this used to be described as
 * display-only. It is not any more: lib/subtree.ts counts these components to
 * order a subtree's deletions, where a child must precede its parent, so an RDN
 * with an escaped comma counted naively would look a level deeper than it is
 * and be staged ahead of its own children. The harness holds such an entry
 * precisely because tools get this wrong.
 */
export function splitDN(dn: string): string[] {
  const parts: string[] = [];
  let current = "";
  let escaped = false;
  for (const ch of dn) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** ancestorsOf returns every DN from the given one up to its topmost component. */
export function ancestorsOf(dn: string): string[] {
  const parts = splitDN(dn);
  const out: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    out.push(parts.slice(i).join(","));
  }
  return out;
}

/**
 * The word pairs a plain-text value can plausibly belong to.
 *
 * A directory has a Boolean syntax, and servers use it — but not always. One of
 * the two servers Alder targets keeps every switch in its configuration as a
 * DirectoryString holding "on" or "off": ninety-two of them in cn=config alone,
 * and not one real Boolean. The other uses the Boolean syntax properly and has
 * none of these. Neither fact is branched on anywhere; the syntax decides which
 * control appears, and this decides whether that control gets a suggestion.
 *
 * "0" and "1" are deliberately absent. They read as a boolean right up until
 * the attribute is nsslapd-auditlog-logrotationsyncmin, which is a number of
 * minutes and whose value is 0. There is nothing in the value that
 * distinguishes the two cases, so neither gets guessed at.
 */
const booleanWords: readonly (readonly [string, string])[] = [
  ["on", "off"],
  ["yes", "no"],
  ["true", "false"],
  ["enabled", "disabled"],
];

/**
 * booleanPairFor returns the two words a value sits between, or null.
 *
 * The pair comes back in the casing of the value it was matched from, so a
 * server writing "off" is offered "on", and one writing "OFF" is offered "ON".
 * This is a suggestion and nothing more: the control it feeds stays a text box,
 * free text remains reachable, and the value sent is whatever is in the box.
 * Correcting "on" to "TRUE" behind the operator's back would be a change nobody
 * asked for, applied silently, which is the one thing this application does not
 * do.
 */
export function booleanPairFor(value: string): [string, string] | null {
  const folded = value.trim().toLowerCase();
  if (folded === "") return null;
  for (const pair of booleanWords) {
    const i = pair.indexOf(folded);
    if (i === -1) continue;
    return [matchCase(pair[0] as string, value), matchCase(pair[1] as string, value)];
  }
  return null;
}

/** matchCase rewrites word in the capitalisation style of sample. */
function matchCase(word: string, sample: string): string {
  const trimmed = sample.trim();
  const head = trimmed.charAt(0);
  if (trimmed === trimmed.toUpperCase() && trimmed !== trimmed.toLowerCase()) {
    return word.toUpperCase();
  }
  if (head === head.toUpperCase() && head !== head.toLowerCase()) {
    return word.charAt(0).toUpperCase() + word.slice(1);
  }
  return word;
}
