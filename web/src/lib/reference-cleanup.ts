import type { ChangeMod, ChangeRequest, Reference } from "@/lib/api";
import { parentOf, rdnOf } from "@/lib/values";

/**
 * The changes that keep references whole when an entry is deleted or renamed.
 *
 * The review already counts what a delete or a rename would leave pointing at
 * nothing; this builds the fix, as ordinary modifications of the referring
 * entries, to be staged with the change and reviewed with it. Nothing here
 * writes anything.
 *
 * - A delete removes the exact stored value from each referring attribute.
 *   The value is the one the directory returned (`uniqueMember` may carry a
 *   `#uid` suffix, and a delete must name what is stored).
 * - A rename replaces the old DN with the new one, keeping any `#uid` suffix,
 *   as a delete of the old value and an add of the new one. A `memberUid`
 *   holds a login, so it changes only when the rename changes the uid.
 *
 * The updates run before the change itself: a server running referential
 * integrity then finds nothing left to fix, rather than a value Alder is
 * about to delete.
 *
 * A reference that is the last value of an attribute the referring entry
 * requires (the only `member` of a groupOfNames) cannot be removed by a
 * modify: the directory refuses it. It is returned in `blocked`, not as an
 * update, and the caller must not stage the delete beside the rest -- applied
 * without it, the delete would leave exactly the dangling reference this was
 * meant to prevent.
 */

export type StagedItem = { change: ChangeRequest; label: string };

export type Cleanup = {
  /** One modification per referring entry, in the order they were found. */
  updates: StagedItem[];
  /** References that stay valid as they are (a memberUid across a move). */
  unaffected: Reference[];
  /**
   * References a delete cannot clean up: each is the last value of an
   * attribute its entry requires. While any is here, nothing is staged.
   */
  blocked: Reference[];
};

const isLogin = (attr: string) => attr.toLowerCase() === "memberuid";

/** The attribute and unescaped value of a single-valued RDN, or null. */
export function rdnParts(rdn: string): { attr: string; value: string } | null {
  let escaped = false;
  let eq = -1;
  for (let i = 0; i < rdn.length; i++) {
    const ch = rdn[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") escaped = true;
    else if (ch === "+") return null; // a multi-valued RDN names no one login
    else if (ch === "=" && eq < 0) eq = i;
  }
  if (eq <= 0) return null;
  const raw = rdn.slice(eq + 1);
  const value = raw.replace(/\\([0-9a-fA-F]{2}|.)/g, (_, esc: string) =>
    esc.length === 2 ? String.fromCharCode(parseInt(esc, 16)) : esc,
  );
  return { attr: rdn.slice(0, eq).trim(), value };
}

/** Where a modrdn change puts the entry. */
export function renamedDN(change: ChangeRequest): string {
  const parent = change.newSuperior?.trim() ? change.newSuperior.trim() : parentOf(change.dn);
  const rdn = change.newRdn ?? rdnOf(change.dn);
  return parent ? `${rdn},${parent}` : rdn;
}

/** The `#uid` part of a Name and Optional UID value, if it has one. */
function uidSuffix(value: string): string {
  const hash = value.lastIndexOf("#");
  return hash > 0 && !value.slice(hash).includes(",") ? value.slice(hash) : "";
}

/** The login the entry has before and after a rename, when it changes. */
function loginChange(change: ChangeRequest): { from: string; to: string } | null {
  const before = rdnParts(rdnOf(change.dn));
  const after = change.newRdn ? rdnParts(change.newRdn) : null;
  if (!before || !after) return null;
  if (before.attr.toLowerCase() !== "uid" || after.attr.toLowerCase() !== "uid") return null;
  if (before.value === after.value) return null;
  // Keeping the old RDN value keeps the old uid on the entry, so the
  // groups that name it by login still name a login it has.
  if (change.deleteOldRdn === false) return null;
  return { from: before.value, to: after.value };
}

export function referenceCleanup(change: ChangeRequest, references: Reference[]): Cleanup {
  const subject = change.dn.toLowerCase();
  const unaffected: Reference[] = [];
  const blocked: Reference[] = [];
  const byEntry = new Map<string, { dn: string; mods: ChangeMod[] }>();
  const modsFor = (dn: string) => {
    const key = dn.toLowerCase();
    let held = byEntry.get(key);
    if (!held) {
      held = { dn, mods: [] };
      byEntry.set(key, held);
    }
    return held.mods;
  };

  const target = change.type === "modrdn" ? renamedDN(change) : "";
  const login = change.type === "modrdn" ? loginChange(change) : null;

  for (const ref of references) {
    // The entry naming itself goes with it.
    if (ref.dn.toLowerCase() === subject) continue;
    if (change.type === "delete") {
      if (ref.lastRequiredValue) {
        blocked.push(ref);
        continue;
      }
      modsFor(ref.dn).push({ op: "delete", name: ref.attribute, values: [{ text: ref.value }] });
      continue;
    }
    if (change.type !== "modrdn") continue;
    if (isLogin(ref.attribute)) {
      if (!login || ref.value !== login.from) {
        unaffected.push(ref);
        continue;
      }
      modsFor(ref.dn).push(
        { op: "delete", name: ref.attribute, values: [{ text: ref.value }] },
        { op: "add", name: ref.attribute, values: [{ text: login.to }] },
      );
      continue;
    }
    modsFor(ref.dn).push(
      { op: "delete", name: ref.attribute, values: [{ text: ref.value }] },
      { op: "add", name: ref.attribute, values: [{ text: target + uidSuffix(ref.value) }] },
    );
  }

  const name = rdnOf(change.dn);
  const updates = [...byEntry.values()]
    .filter((e) => e.mods.length > 0)
    .map(({ dn, mods }) => ({
      change: { dn, type: "modify" as const, mods },
      label:
        change.type === "delete"
          ? `Remove ${name} from ${rdnOf(dn)}`
          : `Update ${rdnOf(dn)} for ${name} → ${rdnOf(target)}`,
    }));
  return { updates, unaffected, blocked };
}

/**
 * The reference cleanup for several deletions at once: a table's selection
 * staged as deletions, checked in the changeset.
 *
 * The single-entry Delete dialog offers "Also remove from these groups"; a
 * bulk "Stage deletions" offered nothing, and applying it left `member` and
 * `memberUid` values naming the deleted users. This is the same cleanup over
 * the whole set, with three differences that only a set has:
 *
 * - an entry that is itself being deleted is not updated first;
 * - one referring entry gets one modification, removing every value the set
 *   leaves dangling in it, rather than one per deleted entry;
 * - a value some staged modification already removes is not removed twice.
 *
 * `blocked` lists the references no value delete can clear (the referrer's
 * last required value), as for one entry. Several deletions can together
 * empty a group none of them empties alone; the plan made after staging is
 * what catches that, since the references say nothing about other values.
 */
export function bulkDeleteCleanup(
  deletes: ChangeRequest[],
  referencesFor: (dn: string) => Reference[],
  staged: ChangeRequest[],
): { updates: StagedItem[]; blocked: Reference[] } {
  const deleting = new Set(
    staged.filter((c) => c.type === "delete").map((c) => c.dn.toLowerCase()),
  );
  for (const d of deletes) deleting.add(d.dn.toLowerCase());
  const alreadyRemoved = new Set<string>();
  for (const c of staged) {
    if (c.type !== "modify") continue;
    for (const m of c.mods ?? []) {
      if (m.op !== "delete") continue;
      for (const v of m.values ?? []) {
        alreadyRemoved.add(valueKey(c.dn, m.name, v.text ?? ""));
      }
    }
  }

  const blocked: Reference[] = [];
  const byEntry = new Map<string, { dn: string; mods: ChangeMod[]; names: string[] }>();
  for (const d of deletes) {
    if (d.type !== "delete") continue;
    for (const ref of referencesFor(d.dn)) {
      if (deleting.has(ref.dn.toLowerCase())) continue;
      if (ref.lastRequiredValue) {
        blocked.push(ref);
        continue;
      }
      const key = valueKey(ref.dn, ref.attribute, ref.value);
      if (alreadyRemoved.has(key)) continue;
      alreadyRemoved.add(key);
      let held = byEntry.get(ref.dn.toLowerCase());
      if (!held) {
        held = { dn: ref.dn, mods: [], names: [] };
        byEntry.set(ref.dn.toLowerCase(), held);
      }
      const name = rdnOf(d.dn);
      if (!held.names.includes(name)) held.names.push(name);
      const same = held.mods.find((m) => m.name.toLowerCase() === ref.attribute.toLowerCase());
      if (same) same.values = [...(same.values ?? []), { text: ref.value }];
      else held.mods.push({ op: "delete", name: ref.attribute, values: [{ text: ref.value }] });
    }
  }

  const updates = [...byEntry.values()].map(({ dn, mods, names }) => ({
    change: { dn, type: "modify" as const, mods },
    label: `Remove ${names.length <= 3 ? names.join(", ") : `${names.length} entries`} from ${rdnOf(dn)}`,
  }));
  return { updates, blocked };
}

function valueKey(dn: string, attribute: string, value: string): string {
  return `${dn.toLowerCase()}\u0000${attribute.toLowerCase()}\u0000${value}`;
}
