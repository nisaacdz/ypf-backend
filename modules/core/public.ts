/**
 * Public interface of the platform core.
 *
 * Other modules (finance, hr, legacy features) import ONLY from
 * "@/modules/core/public". Everything else under modules/core is internal and
 * blocked by the module-boundary lint rule.
 */
import { registerCorePolicies } from "./policy/corePolicies";

registerCorePolicies();

// Identity of the caller
export { actorFromRequest, requestContextFrom, systemActor } from "./actor";
export type { Actor, RequestContext } from "./actor";

// DB typing and RLS context
export type { Db, Tx, DbOrTx } from "./db/types";
export { setActorContext, withActorContext } from "./db/context";

// Audit
export { recordAuditEvent, verifyAuditChain, latestAuditEvents, moduleAuditEvents } from "./audit/auditLog";
export type { AuditEventInput, ChainVerification } from "./audit/auditLog";
export { redact, maskTail } from "./audit/redact";

// Domain events
export { publishEvent, subscribe } from "./events/eventBus";
export type { DomainEvent, EventHandler } from "./events/eventBus";
export { requestOutboxDrain } from "./events/outboxWorker";

// Document numbers
export { nextDocumentNumber, formatDocumentNumber } from "./sequences/documentNumbers";
export type { DocumentNumberSpec } from "./sequences/documentNumbers";

// Field encryption
export { getFieldEncryptor, isEncrypted } from "./crypto";

// Idempotency
export { idempotent } from "./idempotency/middleware";

// Policy engine
export {
  definePermission,
  defineRole,
  defineSodConflict,
  extendRole,
  getRole,
  listRoles,
  conflictsWith,
  SCOPE_TYPES,
} from "./policy/registry";
export type { PermissionDef, RoleDef, ScopeType } from "./policy/registry";
export { evaluate, isActive, scopesFor } from "./policy/engine";
export type { Decision, Grant, PolicyContext, Scope, Subject } from "./policy/engine";
export { notCreator, notPriorActor, withinApprovalLimit } from "./policy/rules";
export { requirePermission, can, checkPermission, getRequestSubject } from "./policy/middleware";
export { loadSubject, assignRole, revokeRole, revokeAllRoles, activeRoleHolders } from "./policy/assignments";
// Granting inside a caller's transaction (the caller has authorised it, e.g. Studio's comms lead for a volunteer),
// and the role-change request engine (an app lead asks, the UMS super admin decides).
export { grantRoleInTx, revokeRoleInTx } from "./policy/assignments";
export { createRoleRequest, decideRoleRequest, cancelRoleRequest, listRoleRequests } from "./policy/roleRequests";
export type { RoleRequestRow } from "./policy/roleRequests";
export { CorePermissions, CoreRoles } from "./policy/corePolicies";

// Sessions, MFA, assurance (used by the shared auth middleware and modules)
export {
  attachAuthState,
  createSession,
  getAuthState,
  getLiveSession,
  revokeAllSessions,
  revokeSession,
  touchSession,
  useUpApprovalPin,
} from "./identity/sessions";
export type { SessionRow } from "./identity/sessions";
export { computeAal, hasFreshStepUp, hasFreshApproval, requireApprovalPin, usesApprovalPin, APPROVAL_PIN_SECONDS } from "./identity/assurance";
export { pinStatus, pinProblem, createPin, changePin, resetPin, enterPin, type PinStatus } from "./identity/approvalPin";
export { getMfaStatus } from "./identity/mfa";
export type { Aal, SessionAuthState } from "./identity/assurance";

// Workflow / approval engine
export { defineWorkflow, getWorkflow } from "./workflow/registry";
export type { WorkflowDef } from "./workflow/registry";
export {
  submitForApproval,
  decide,
  cancelApproval,
  listMyTasks,
  getInstanceDetail,
  latestInstanceFor,
} from "./workflow/engine";
export type { Decision as ApprovalDecision, DecideOutcome, SubmitInput } from "./workflow/engine";
export type { WorkflowFacts, PolicyRules } from "./workflow/rules";
export { getActivePolicy } from "./workflow/policies";
export { createDelegation } from "./workflow/delegations";

// AI gateway (the only way to call a language model)
export { defineAiFeature, definePrompt, getAiFeature } from "./ai/registry";
export type { AiFeatureDef, PromptDef, AiDataClass } from "./ai/registry";
export { generate, runWithTools, isAiFeatureEnabled, setAiProvider } from "./ai/gateway";
export type { AiResult, AiStatus, AiTool, GenerateInput, RunWithToolsInput } from "./ai/gateway";
export { restorePii } from "./ai/redaction";
export type { UntrustedDocument } from "./ai/untrusted";
export { FakeProvider } from "./ai/providers/fake";
export type { AiProvider, AttachmentMediaType } from "./ai/types";

// Shared kernel tables other modules may reference (FKs, joins)
export { LegalEntities, RoleAssignments, RoleRequests } from "./db/schema";

// Wiring (used by app bootstrap only). The HTTP router lives in
// "@/modules/core/routes" so this file never imports the auth middleware.
export { registerCoreJobs } from "./jobs/register";
