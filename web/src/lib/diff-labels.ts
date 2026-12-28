import type { components } from "@/lib/api.gen";

type Blocked = components["schemas"]["DiffCandidateBlocked"];
type Reason = components["schemas"]["DiffReasonCode"];

/**
 * Why a comparison offers no change, in words. The code is still shown beside
 * the sentence, small, because it is what the command line and the API say
 * and what someone searches the documentation for.
 */
export const BLOCKED_TEXT: Record<Blocked, string> = {
  source_not_live: "the source is a file, not this directory, so there is nothing to change",
  incomplete_comparison: "the comparison is incomplete, so a removal could take away something that is still needed",
  nothing_to_change: "the two sides already agree",
  unknown_difference: "whether the two sides differ could not be established",
  only_unchangeable_attributes: "only attributes the server maintains differ, and no write can set them",
  unresolvable_rename: "the entry was renamed in a way a single rename cannot reproduce",
  metadata_only: "only metadata differs (where the definition came from), which changes nothing it does",
  schema_not_editable: "this session cannot write schema on this server",
  schema_target_required: "this server keeps schema in several entries; choose which one to write to",
  server_defined: "the server defines this itself, so it is reported and not changed",
  non_numeric_oid: "the definition has a name in place of a numeric OID, which this server would refuse",
  unresolved_reference: "it refers to a definition neither side holds",
  dependency_cycle: "its definitions depend on one another in a cycle, so no order of writes works",
  unbuildable_definition: "the definition could not be written back in a form the server accepts",
};

/** Why a difference is unknown, in words. */
export const UNKNOWN_TEXT: Record<Reason, string> = {
  search_limit_reached: "the search reached its limit, so one side may be incomplete",
  scope_mismatch: "the two sides cover different parts of the tree",
  insufficient_access: "this login cannot read everything on one side",
  access_not_verified: "whether this login can read everything was not established",
  schema_unavailable: "a schema needed to compare the values was not available",
  schema_partial: "only part of a schema needed to compare the values was available",
};

/** The sentence for a code, falling back to the code for one this build does not know. */
export function blockedText(code: string): string {
  return (BLOCKED_TEXT as Record<string, string>)[code] ?? code.replaceAll("_", " ");
}

export function unknownText(code: string): string {
  return (UNKNOWN_TEXT as Record<string, string>)[code] ?? code.replaceAll("_", " ");
}
