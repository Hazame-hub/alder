import type { ChangeMod, ChangeRequest, EntryView, Reference } from "@/lib/api";
import { isDnMembership, isLoginMembership, loginOf, membershipToolAttributes, memberKey } from "@/lib/group-members";
import { displayText } from "@/lib/values";

/** Whether an entry is somebody, and so belongs in groups. */
export function looksLikeMember(entry: EntryView): boolean {
  const classes = valuesOf(entry, "objectClass").map((c) => c.toLowerCase());
  return classes.some((c) =>
    ["person", "organizationalperson", "inetorgperson", "posixaccount", "account"].includes(c),
  );
}

/** The references that are memberships: member, uniqueMember, memberUid. */
export function memberships(references: Reference[]): Reference[] {
  return references.filter((r) => isDnMembership(r.attribute) || isLoginMembership(r.attribute));
}

export function valuesOf(entry: EntryView, attribute: string): string[] {
  const folded = attribute.toLowerCase();
  const attr = entry.attributes.find((a) => (a.name.split(";")[0] ?? a.name).toLowerCase() === folded);
  return (attr?.values ?? []).map(displayText).filter((v) => v !== "");
}

/** The login a person has: their uid, or the uid in their name. */
export function loginFor(person: EntryView): string | null {
  return valuesOf(person, "uid")[0] ?? loginOf(person.dn);
}

export type JoinPlan = { ok: true; change: ChangeRequest; attributes: string[] } | { ok: false; message: string };

/**
 * The one modification that puts a person in a group.
 *
 * Written to the group's DN-valued membership attribute when it has one, and
 * to memberUid on a posixGroup that names members by login. An RFC 2307bis
 * group that already keeps memberUid beside member gets both, so the two
 * lists stay in step. An add naming a value the group holds is refused whole
 * by both servers, so a value already there is left out.
 */
export function joinGroup(person: EntryView, group: EntryView): JoinPlan {
  return joinGroupAs({ dn: person.dn, login: loginFor(person) }, group);
}

/**
 * joinGroup for somebody who need not exist yet: a new user from a template is
 * put in its groups by changes staged after its add, so all there is of it is
 * the DN and the uid the add will give it.
 */
export function joinGroupAs(person: { dn: string; login: string | null }, group: EntryView): JoinPlan {
  const tool = membershipToolAttributes(group.membershipAttributes)[0];
  if (!tool) {
    return {
      ok: false,
      message: "This entry's classes permit no membership attribute (member, uniqueMember or memberUid).",
    };
  }
  const mods: ChangeMod[] = [];
  const login = person.login;
  if (isDnMembership(tool)) {
    const held = new Set(valuesOf(group, tool).map(memberKey));
    if (!held.has(memberKey(person.dn))) mods.push({ op: "add", name: tool, values: [{ text: person.dn }] });
    const keepsLogins = (group.membershipAttributes ?? []).find(isLoginMembership);
    if (keepsLogins && login && valuesOf(group, keepsLogins).length > 0 && !valuesOf(group, keepsLogins).includes(login)) {
      mods.push({ op: "add", name: keepsLogins, values: [{ text: login }] });
    }
  } else {
    if (!login) return { ok: false, message: "This group names members by login, and this entry has no uid." };
    if (!valuesOf(group, tool).includes(login)) mods.push({ op: "add", name: tool, values: [{ text: login }] });
  }
  if (mods.length === 0) return { ok: false, message: "Already a member of this group." };
  return { ok: true, change: { dn: group.dn, type: "modify", mods }, attributes: mods.map((m) => m.name) };
}
