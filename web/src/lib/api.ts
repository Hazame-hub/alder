import createClient from "openapi-fetch";
import type { components, paths } from "./api.gen";

// One typed client for the whole app, generated from the same api/openapi.yaml
// the Go server is generated from. A field the server does not send is a type
// error here, which is the entire point of the spec-first arrangement.
export const api = createClient<paths>({
  baseUrl: "/api/v1",
  // The session cookie is httpOnly and SameSite=Strict; the browser attaches it
  // and no script here can read it.
  credentials: "same-origin",
});

export type Schemas = components["schemas"];

export type SessionInfo = Schemas["SessionInfo"];
export type Capabilities = Schemas["Capabilities"];
export type TreeNode = Schemas["TreeNode"];
export type TreePage = Schemas["TreePage"];
export type EntryView = Schemas["EntryView"];
export type EntryAttribute = Schemas["EntryAttribute"];
export type AttributeKind = Schemas["AttributeKind"];
export type AttributeValue = Schemas["AttributeValue"];
export type Requirements = Schemas["Requirements"];
export type SearchResponse = Schemas["SearchResponse"];
export type CountResult = Schemas["CountResult"];
export type MonitorAccess = Schemas["MonitorAccess"];
export type SearchResultEntry = Schemas["SearchResultEntry"];
export type ObjectViewList = Schemas["ObjectViewList"];
export type ObjectView = Schemas["ObjectView"];
export type ObjectViewId = Schemas["ObjectView"]["id"];
export type ObjectViewColumn = Schemas["ObjectViewColumn"];
export type EntryTemplate = Schemas["EntryTemplate"];
export type TemplateRendering = Schemas["TemplateRendering"];
export type ReferenceList = Schemas["ReferenceList"];
export type Reference = Schemas["Reference"];
export type MemberList = Schemas["MemberList"];
export type MemberAudit = Schemas["MemberAudit"];
export type MemberAuditGroup = Schemas["MemberAuditGroup"];
export type EntryComparison = Schemas["EntryComparison"];
export type InventoryResponse = Schemas["InventoryResponse"];
export type ResolveResult = Schemas["ResolveResult"];
export type Destination = Schemas["Destination"];
export type InventoryRow = Schemas["InventoryRow"];
export type AttributeComparison = Schemas["AttributeComparison"];
export type ExpandedMember = Schemas["ExpandedMember"];
export type SchemaView = Schemas["SchemaView"];
export type ObjectClassSummary = Schemas["ObjectClassSummary"];
export type ObjectClassDetail = Schemas["ObjectClassDetail"];
export type AttributeTypeSummary = Schemas["AttributeTypeSummary"];
export type AttributeTypeDetail = Schemas["AttributeTypeDetail"];
export type SyntaxSummary = Schemas["SyntaxSummary"];
export type MatchingRuleSummary = Schemas["MatchingRuleSummary"];
export type ChangeRequest = Schemas["ChangeRequest"];
export type ChangePreview = Schemas["ChangePreview"];
export type ChangeMod = Schemas["ChangeMod"];
export type ApplyResult = Schemas["ApplyResult"];
export type SchemaWrite = Schemas["SchemaWrite"];
export type ObjectClassInput = Schemas["ObjectClassInput"];
export type AttributeTypeInput = Schemas["AttributeTypeInput"];
export type SchemaTarget = Schemas["SchemaTarget"];
export type ChangesetPreview = Schemas["ChangesetPreview"];
export type ChangesetResult = Schemas["ChangesetResult"];
export type Plan = Schemas["Plan"];
export type PlanItem = Schemas["PlanItem"];
export type PlanAction = Schemas["PlanAction"];
export type PlanProblemCode = Schemas["PlanProblemCode"];
export type ChangeOutcome = Schemas["ChangeOutcome"];
export type ChangesetOutcome = Schemas["ChangesetOutcome"];
export type ImportResult = Schemas["ImportResult"];
export type ApiError = Schemas["Error"];
export type RecoveryBundle = Schemas["RecoveryBundle"];
export type RecoveryInspection = Schemas["RecoveryInspection"];
export type RecoveryAssessment = Schemas["RecoveryAssessment"];
export type RecoveryReason = Schemas["RecoveryReason"];
export type RecoveryReasonCode = Schemas["RecoveryReasonCode"];
export type RecoveryRecoverability = Schemas["RecoveryRecoverability"];
export type RecoveryDriftState = Schemas["RecoveryDriftState"];
export type RecoveryStep = Schemas["RecoveryStep"];

/**
 * ApiFailure carries the server's structured error so a component can show the
 * message the API wrote rather than inventing its own.
 */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: ApiError["error"] | "unknown";
  readonly detail?: string;
  readonly ldapCode?: number;
  /** What the result code usually means for what was attempted. */
  readonly hint?: string;
  /** The directory's own words about a refused write. Untrusted text. */
  readonly serverMessage?: string;
  /**
   * A more precise reason beside the code, where the code has to stay what an
   * earlier release sent — `plan_stale` rides beside `conflict`.
   */
  readonly cause?: ApiError["cause"];
  /** The changes or records the error is about, by position and DN. */
  readonly affected?: ApiError["affected"];
  /** Where to look about the refusal: which screen answers it, for which entry. */
  readonly remedy?: ApiError["remedy"];
  /** With `project_invalid`: every problem the project has. Untrusted text. */
  readonly problems?: ApiError["problems"];

  constructor(status: number, body?: ApiError) {
    super(body?.message ?? `Request failed with status ${status}`);
    this.name = "ApiFailure";
    this.status = status;
    this.code = body?.error ?? "unknown";
    this.detail = body?.detail;
    this.ldapCode = body?.ldapCode;
    this.hint = body?.hint;
    this.serverMessage = body?.serverMessage;
    this.cause = body?.cause;
    this.affected = body?.affected;
    this.remedy = body?.remedy;
    this.problems = body?.problems;
  }

  /**
   * True when a checked plan was refused because the directory, or the request,
   * no longer matches it. The only way forward is to plan again: the server did
   * not apply anything, and nothing may be applied on the strength of the old
   * plan.
   */
  get isStalePlan() {
    return (
      (this.status === 409 && this.cause === "plan_stale") ||
      this.code === "plan_mismatch"
    );
  }

  /** True when the session is gone and the user must connect again. */
  get isUnauthorized() {
    return this.status === 401;
  }
}

/**
 * unwrap turns openapi-fetch's `{ data, error }` into a value or a throw, which
 * is what TanStack Query expects.
 */
export function unwrap<T>(res: {
  data?: T;
  error?: unknown;
  response: Response;
}): T {
  if (res.error !== undefined || res.data === undefined) {
    throw new ApiFailure(
      res.response.status,
      res.error as ApiError | undefined,
    );
  }
  return res.data;
}
