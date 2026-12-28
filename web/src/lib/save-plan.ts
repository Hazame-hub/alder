import type {
  AttributeValue,
  ChangeRequest,
  EntryView,
  Plan,
  PlanItem,
  SessionInfo,
} from "@/lib/api";
import { safeText } from "@/lib/display";
import { savedPlanFormat, savedPlanVersion, sessionLabel } from "@/lib/saved-plan";

/**
 * Saving a checked plan from the changeset, as `alder plan --output` saves
 * one: the file `alder apply --plan` applies, or the changeset's "Load plan"
 * loads, through any Alder (docs/proposals/saved-plans.md).
 *
 * It is the command line's writer (internal/cli/savedplan.go, writeSaved)
 * done in the page, over the same API, so the two produce the same file:
 *
 * - each change is the plan's own record, with no baseline (a baseline means
 *   nothing outside the process that made it);
 * - a modification expects the attributes it touches as the entry holds them
 *   now; a deletion expects the whole entry, exhaustively; a rename expects
 *   the entry's identity, its naming values and how many entries are below
 *   it; an add expects nothing, since planning it where the entry exists is
 *   already a conflict;
 * - the saved changes are planned once more, exactly as an apply will plan
 *   them, and the file is offered only when every one applies and the plan
 *   is the one shown. Otherwise nothing is saved.
 *
 * What it will not save is what the command line will not: a password
 * change (the password is never written down, and this page has no way to
 * supply it later), a change with its own expectation, a value the server
 * withheld, a sensitive attribute in an expectation.
 */

export type SavePlanDeps = {
  /** GET /entry, or null when the entry is not there. */
  readEntry: (dn: string, operational: boolean) => Promise<EntryView | null>;
  /** Every name and OID of each attribute type, lowercased, to its name. */
  attributeNames: () => Promise<Map<string, string>>;
  /** POST /plan of the saved changes, reconcile off. */
  plan: (changes: ChangeRequest[]) => Promise<Plan>;
};

export type SavePlanInput = {
  /** The checked plan the review shows. */
  plan: Plan;
  /** The changes as staged, which the plan was made from. */
  staged: ChangeRequest[];
  session: SessionInfo;
  alderVersion: string;
  /** For the file's createdAt; the clock, outside tests. */
  now?: Date;
};

export type SavedPlanFile = {
  format: string;
  version: number;
  createdAt: string;
  alderVersion: string;
  input: { kind: "changes"; digest: string };
  environment: { host: string; bindDn: string; configBindDn?: string };
  changes: ChangeRequest[];
  unchanged: number;
};

export type SavePlanResult =
  | { ok: true; file: SavedPlanFile; text: string; count: number }
  | { ok: false; message: string };

const identityAttributes = ["entryUUID", "nsUniqueId"];

class NotSaved extends Error {}

const refuse = (message: string): never => {
  throw new NotSaved(message);
};

function baseName(name: string): string {
  const i = name.indexOf(";");
  return i < 0 ? name : name.slice(0, i);
}

function wholeValues(values: AttributeValue[]): boolean {
  return values.every((v) => v.text !== undefined || v.base64 !== undefined);
}

/** What a saved file may hold of a value: its content, never its size. */
function stripValue(v: AttributeValue): AttributeValue {
  return v.base64 !== undefined ? { base64: v.base64 } : { text: v.text };
}

async function entryOf(deps: SavePlanDeps, dn: string, operational: boolean): Promise<EntryView> {
  const entry = await deps.readEntry(dn, operational);
  if (!entry) {
    refuse(`${safeText(dn)} was removed while the plan was being saved. Check again, then save.`);
  }
  return entry as EntryView;
}

async function expectModify(
  deps: SavePlanDeps,
  change: ChangeRequest,
  names: Map<string, string>,
): Promise<ChangeRequest["expect"]> {
  const entry = await entryOf(deps, change.dn, false);
  const canonical = (n: string) => names.get(n.toLowerCase()) ?? n;
  const attributes: { name: string; values: AttributeValue[] }[] = [];
  const seen = new Set<string>();
  for (const m of change.mods ?? []) {
    const name = canonical(m.name);
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const held: AttributeValue[] = [];
    for (const a of entry.attributes) {
      if (canonical(a.name).toLowerCase() !== key) continue;
      if (a.withheld) {
        refuse(
          `${safeText(m.name)} of ${safeText(change.dn)} is sensitive, and its value cannot be expected. Apply this change from the changeset instead.`,
        );
      }
      if (!wholeValues(a.values)) {
        refuse(`A value of ${safeText(a.name)} on ${safeText(change.dn)} was not read whole.`);
      }
      held.push(...a.values.map(stripValue));
    }
    attributes.push({ name, values: held });
  }
  return { attributes };
}

async function expectDelete(deps: SavePlanDeps, change: ChangeRequest): Promise<ChangeRequest["expect"]> {
  const entry = await entryOf(deps, change.dn, false);
  const attributes: { name: string; values: AttributeValue[] }[] = [];
  for (const a of entry.attributes) {
    // A sensitive attribute cannot be expected and is not counted.
    if (a.withheld) continue;
    if (!wholeValues(a.values)) {
      refuse(`A value of ${safeText(a.name)} on ${safeText(change.dn)} was not read whole.`);
    }
    attributes.push({ name: a.name, values: a.values.map(stripValue) });
  }
  return { attributes, exhaustive: true };
}

async function expectRename(
  deps: SavePlanDeps,
  change: ChangeRequest,
  item: PlanItem,
): Promise<ChangeRequest["expect"]> {
  if (item.subordinates?.truncated) {
    refuse(
      `${safeText(change.dn)} has at least ${item.subordinates.count} entries below it, more than a saved plan counts.`,
    );
  }
  const below = item.subordinates?.count ?? 0;
  const entry = await entryOf(deps, change.dn, true);
  const held = (attr: string) => {
    const out = { name: attr, values: [] as AttributeValue[] };
    for (const a of entry.attributes) {
      if (baseName(a.name).toLowerCase() !== attr.toLowerCase()) continue;
      if (a.withheld) {
        refuse(`${safeText(a.name)} of ${safeText(change.dn)} was withheld, and its value cannot be expected.`);
      }
      if (!wholeValues(a.values)) {
        refuse(`A value of ${safeText(a.name)} on ${safeText(change.dn)} was not read whole.`);
      }
      out.name = a.name;
      out.values.push(...a.values.map(stripValue));
    }
    return out;
  };
  const attributes: { name: string; values: AttributeValue[] }[] = [];
  const identity = identityAttributes.map(held).find((a) => a.values.length > 0);
  if (!identity) {
    refuse(
      `${safeText(change.dn)} has no entryUUID or nsUniqueId this bind can read, so the entry the plan moves cannot be told apart from another later given its name.`,
    );
  }
  attributes.push(identity as { name: string; values: AttributeValue[] });
  const seen = new Set<string>();
  for (const type of rdnTypes(change.dn)) {
    if (seen.has(type.toLowerCase())) continue;
    seen.add(type.toLowerCase());
    attributes.push(held(type));
  }
  return { attributes, subordinates: below };
}

/** The attribute types of a DN's first RDN, unescaped enough to name them. */
export function rdnTypes(dn: string): string[] {
  const types: string[] = [];
  let i = 0;
  let start = 0;
  let inType = true;
  for (; i < dn.length; i++) {
    const c = dn[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inType && c === "=") {
      types.push(dn.slice(start, i).trim());
      inType = false;
    } else if (!inType && c === "+") {
      start = i + 1;
      inType = true;
    } else if (!inType && c === ",") {
      break;
    }
  }
  return types;
}

function withheldName(change: ChangeRequest): string | undefined {
  const lists = [
    ...(change.attributes ?? []).map((a) => ({ name: a.name, values: a.values })),
    ...(change.mods ?? []).map((m) => ({ name: m.name, values: m.values ?? [] })),
  ];
  for (const { name, values } of lists) {
    if (!wholeValues(values)) return name;
  }
  return undefined;
}

/** The record as a saved plan holds it: the plan's own, without its baseline. */
function savedRecord(record: ChangeRequest): ChangeRequest {
  const { baseline: _baseline, expect: _expect, newPassword: _password, ...rest } = record;
  void _baseline;
  void _expect;
  void _password;
  return {
    ...rest,
    ...(rest.attributes
      ? { attributes: rest.attributes.map((a) => ({ name: a.name, values: a.values.map(stripValue) })) }
      : {}),
    ...(rest.mods
      ? {
          mods: rest.mods.map((m) => ({
            op: m.op,
            name: m.name,
            ...(m.values ? { values: m.values.map(stripValue) } : {}),
          })),
        }
      : {}),
  };
}

const applies = (item: PlanItem) => item.record !== undefined && item.baseline !== undefined;

function membershipKey(item: PlanItem): string {
  return (item.membership ?? [])
    .filter((c) => c.gained.length > 0 || c.removed.length > 0)
    .map(
      (c) =>
        `${c.attribute.toLowerCase()}\u0000+${[...c.gained].sort().join("\u0000")}\u0000-${[...c.removed].sort().join("\u0000")}`,
    )
    .sort()
    .join("\u0001");
}

function subordinatesKey(item: PlanItem): string {
  return item.subordinates ? `${item.subordinates.count}/${item.subordinates.truncated}` : "";
}

/**
 * Why the plan of the saved changes is not the one shown, or null. The same
 * comparison the command line makes: action, membership and the count below.
 */
function sameAsShown(shown: PlanItem[], fresh: Plan): string | null {
  const byIndex = new Map(fresh.items.map((i) => [i.index, i]));
  for (const [i, was] of shown.entries()) {
    const now = byIndex.get(i);
    const moved = (what: string) => `${safeText(was.dn)} changed after the plan was shown: ${what}.`;
    if (!now) return moved("it is not in the plan of the saved changes");
    if (now.action !== was.action) return moved(`it is now a ${now.action}, and was shown as a ${was.action}`);
    if (membershipKey(now) !== membershipKey(was)) return moved("what it does to group membership is not what was shown");
    if (subordinatesKey(now) !== subordinatesKey(was)) return moved("the number of entries below it is not the one shown");
  }
  return null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The saved plan of a checked plan, or why there is none. */
export async function buildSavedPlan(deps: SavePlanDeps, input: SavePlanInput): Promise<SavePlanResult> {
  try {
    const { plan, staged, session } = input;
    for (const [i, c] of staged.entries()) {
      if (c.expect !== undefined) {
        refuse(
          `Change ${i + 1} carries its own expectation, from a recovery bundle or a saved plan, which a saved plan does not keep. Apply it from the changeset.`,
        );
      }
    }
    const blocked = plan.items.filter((i) => i.action === "conflict" || i.action === "invalid");
    if (blocked.length > 0) {
      refuse(
        `${blocked.length === 1 ? "1 change does" : `${blocked.length} changes do`} not apply as things stand, and a saved plan is applied whole or not at all. Resolve ${blocked.length === 1 ? "it" : "them"}, check again, then save.`,
      );
    }
    let names: Map<string, string> | null = null;
    const changes: ChangeRequest[] = [];
    const shown: PlanItem[] = [];
    for (const item of plan.items) {
      if (!applies(item)) continue;
      const change = savedRecord(item.record as ChangeRequest);
      switch (item.action) {
        case "add":
          break;
        case "modify":
          names ??= await deps.attributeNames();
          change.expect = await expectModify(deps, change, names);
          break;
        case "delete":
          change.expect = await expectDelete(deps, change);
          break;
        case "rename":
          change.expect = await expectRename(deps, change, item);
          break;
        case "set_password":
          refuse(
            `The password change of ${safeText(item.dn)} cannot be saved here: a saved plan never holds a password, and this page cannot supply it at apply. Save it with alder plan --output, leaving the password out, and give it to alder apply --plan.`,
          );
          break;
        default:
          refuse(`${item.action} of ${safeText(item.dn)} is not a change a saved plan holds.`);
      }
      const name = withheldName(change);
      if (name !== undefined) {
        refuse(`A value of ${safeText(name)} on ${safeText(item.dn)} was withheld from the plan, so a file of it could not be applied.`);
      }
      changes.push(change);
      shown.push(item);
    }
    if (changes.length === 0) {
      refuse("Nothing in this plan would change the directory, so there is nothing to save.");
    }
    const fresh = await deps.plan(changes);
    const applicable = fresh.items.filter(applies).length;
    const stale = fresh.items.some((i) => i.action === "conflict" || i.action === "invalid");
    if (stale || applicable !== changes.length) {
      refuse(
        `${applicable} of ${changes.length} saved changes would apply: the directory changed after the plan was made. Check again, then save.`,
      );
    }
    const moved = sameAsShown(shown, fresh);
    if (moved) refuse(`${moved} Check again, then save.`);

    const configBindDn = session.configBindDn ?? "";
    const createdAt = new Date(Math.floor((input.now ?? new Date()).getTime() / 1000) * 1000)
      .toISOString()
      .replace(".000Z", "Z");
    const file: SavedPlanFile = {
      format: savedPlanFormat,
      version: savedPlanVersion,
      createdAt,
      alderVersion: input.alderVersion,
      input: { kind: "changes", digest: `sha256:${await sha256Hex(JSON.stringify(staged))}` },
      environment: {
        host: sessionLabel(session),
        bindDn: session.bindDn ?? "",
        ...(configBindDn !== "" ? { configBindDn } : {}),
      },
      changes,
      unchanged: plan.counts.unchanged,
    };
    return { ok: true, file, text: `${JSON.stringify(file, null, 2)}\n`, count: changes.length };
  } catch (e) {
    if (e instanceof NotSaved) return { ok: false, message: e.message };
    throw e;
  }
}
