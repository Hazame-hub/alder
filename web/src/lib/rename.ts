import type { ChangeRequest } from "@/lib/api";
import { parentOf, splitDN } from "@/lib/values";

/**
 * Rename and move, worked out before the review.
 *
 * The server is the authority on DN syntax and on whether the new parent
 * exists; the plan says both. What is checked here is what can be said while
 * typing, so the dialog can name the problem beside the field instead of a
 * review opening only to refuse: a component with no "=", a dangling escape,
 * and a move below the entry itself, which no directory takes.
 */

/**
 * The object classes that make an entry a place to put others. A picker
 * restriction, not a rule: any entry can hold children if its server allows it,
 * and the box stays editable for those.
 */
export const containerFilter =
  "(|(objectClass=organizationalUnit)(objectClass=organization)(objectClass=domain)" +
  "(objectClass=dcObject)(objectClass=container)(objectClass=nsContainer))";

const attrType = /^\s*([A-Za-z][A-Za-z0-9-]*|\d+(?:\.\d+)+)\s*=/;

/** rdnProblem says what is wrong with one RDN (possibly multi-valued), or null. */
export function rdnProblem(rdn: string): string | null {
  if (rdn.trim() === "") return "An empty component.";
  for (const ava of splitUnescaped(rdn, "+")) {
    if (!attrType.test(ava)) {
      return `"${ava.trim()}" is not written as attribute=value.`;
    }
    if (ava.slice(ava.indexOf("=") + 1).trim() === "") {
      return `"${ava.trim()}" has no value.`;
    }
  }
  if (endsInEscape(rdn)) return "It ends in a lone backslash.";
  return null;
}

/** dnProblem says what is wrong with a DN as typed, or null when it reads as one. */
export function dnProblem(dn: string): string | null {
  if (dn.trim() === "") return "Give a DN.";
  for (const rdn of splitDN(dn)) {
    const p = rdnProblem(rdn);
    if (p) return p;
  }
  return null;
}

/**
 * normalDn is a comparison form: attribute types lower-cased, spaces around
 * separators dropped, values compared case-insensitively. That is right for
 * the naming attributes a container uses (ou, dc, cn, o), whose matching rules
 * ignore case. It is used to decide whether a move is a move, never to write.
 */
export function normalDn(dn: string): string {
  return splitDN(dn)
    .map((rdn) =>
      splitUnescaped(rdn, "+")
        .map((ava) => {
          const i = ava.indexOf("=");
          if (i < 0) return ava.trim().toLowerCase();
          return `${ava.slice(0, i).trim().toLowerCase()}=${ava.slice(i + 1).trim().toLowerCase()}`;
        })
        .sort()
        .join("+"),
    )
    .join(",");
}

/** isAtOrBelow reports whether dn is base itself or somewhere beneath it. */
export function isAtOrBelow(dn: string, base: string): boolean {
  const d = normalDn(dn);
  const b = normalDn(base);
  return d === b || d.endsWith(`,${b}`);
}

export type RenamePlan =
  | { ok: true; change: ChangeRequest; moves: boolean; target: string }
  | { ok: false; field: "rdn" | "parent"; message: string };

/**
 * planRename turns the dialog's fields into a modrdn.
 *
 * The parent box starts at the current parent. Left there, the change is a
 * rename in place and carries no newSuperior, which is what it carried before
 * there was a box at all; changed, it is a move.
 */
export function planRename(input: {
  dn: string;
  newRdn: string;
  deleteOldRdn: boolean;
  parent: string;
}): RenamePlan {
  const rdn = input.newRdn.trim();
  const rdnIssue = rdnProblem(rdn);
  if (rdnIssue) return { ok: false, field: "rdn", message: rdnIssue };
  if (splitDN(rdn).length > 1) {
    return {
      ok: false,
      field: "rdn",
      message: "One RDN only. To move the entry, change its parent below.",
    };
  }
  const current = parentOf(input.dn);
  const parent = input.parent.trim() === "" ? current : input.parent.trim();
  const parentIssue = dnProblem(parent);
  if (parentIssue) return { ok: false, field: "parent", message: parentIssue };
  if (isAtOrBelow(parent, input.dn)) {
    return {
      ok: false,
      field: "parent",
      message: "An entry cannot be moved below itself.",
    };
  }
  const moves = normalDn(parent) !== normalDn(current);
  const target = `${rdn},${parent}`;
  if (!moves && normalDn(target) === normalDn(input.dn) && rdn === splitDN(input.dn)[0]) {
    return {
      ok: false,
      field: "rdn",
      message: "Nothing changes: give a new RDN, or a new parent to move it.",
    };
  }
  return {
    ok: true,
    moves,
    target,
    change: {
      dn: input.dn,
      type: "modrdn",
      newRdn: rdn,
      deleteOldRdn: input.deleteOldRdn,
      ...(moves ? { newSuperior: parent } : {}),
    },
  };
}

function splitUnescaped(s: string, sep: string): string[] {
  const parts: string[] = [];
  let current = "";
  let escaped = false;
  for (const ch of s) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === "\\") {
      current += ch;
      escaped = true;
    } else if (ch === sep) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function endsInEscape(s: string): boolean {
  let n = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === "\\"; i--) n++;
  return n % 2 === 1;
}
