/**
 * The approval workflow engine.
 *
 *   // In the module, inside the same transaction that marks the record "submitted":
 *   const { instance } = await submitForApproval({
 *     docType: "finance.payment_voucher",
 *     resource: { id: pv.id },
 *     facts: {
 *       amount: { value: pv.total, currency: "GHS" },
 *       scope: { type: "project", id: pv.projectId },
 *       createdBy: pv.createdBy,
 *     },
 *     actor,
 *   }, tx);
 *
 *   // Later, in the module's "approve" route, with the record's *current* facts:
 *   const outcome = await decide({ instanceId, decision: "APPROVE", currentFacts, actor, auth }, tx);
 *   if (outcome.status === "APPROVED") ...mark the record approved in the same tx...
 *
 * Guarantees:
 * - The chain is resolved from the ACTIVE policy at submission and frozen.
 * - Approvers are found through the policy engine (role, scope, limits, MFA).
 * - Segregation of duties: the requester can't decide; nobody decides twice
 *   on one request (also a unique index); a delegate and their delegator
 *   count as the same person.
 * - If the record's facts change after submission, the request is invalidated.
 */
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { WorkflowDecisions, WorkflowInstances, WorkflowSteps } from "../db/schema";
import type { DbOrTx, Tx } from "../db/types";
import { systemActor, type Actor, type RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { publishEvent } from "../events/eventBus";
import type { SessionAuthState } from "../identity/assurance";
import { DEFAULT_STEP_UP_SECONDS, stepUpDenial } from "../identity/assurance";
import { loadSubject } from "../policy/assignments";
import { evaluate, type Subject } from "../policy/engine";
import { getRole } from "../policy/registry";
import { activeDelegationsFor } from "./delegations";
import { getActivePolicy } from "./policies";
import { getWorkflow } from "./registry";
import { hashFacts, resolveSteps, WorkflowRuleError, type PolicyRules, type WorkflowFacts } from "./rules";

export type InstanceRow = typeof WorkflowInstances.$inferSelect;
export type StepRow = typeof WorkflowSteps.$inferSelect;
export type DecisionRow = typeof WorkflowDecisions.$inferSelect;
export type Decision = "APPROVE" | "REJECT" | "RETURN";

async function inTx<T>(tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return tx ? fn(tx) : dbClient.db.transaction(fn);
}

function userId(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("Approvals are made by people", 400);
  return actor.constituentId;
}

function dueAt(slaHours: number | null, from: Date): Date | null {
  return slaHours ? new Date(from.getTime() + slaHours * 3600_000) : null;
}

// ─── Eligibility (pure) ─────────────────────────────────────────────────────

export interface EligibilityInput {
  actorSubject: Subject;
  /** Delegations in force for the actor: delegator subject + optional permission filter. */
  delegators: { subject: Subject; permission: string | null }[];
  step: Pick<StepRow, "permission" | "scopeType" | "scopeId">;
  facts: WorkflowFacts;
  /** Requester + everyone (and every delegator) who already decided on this request. */
  priorActors: Set<string>;
  auth?: SessionAuthState;
}

export interface Eligibility {
  allowed: boolean;
  onBehalfOf: string | null;
  reason: string | null;
}

export function checkEligibility(input: EligibilityInput): Eligibility {
  const me = input.actorSubject.constituentId;
  if (me === input.facts.createdBy) return { allowed: false, onBehalfOf: null, reason: "SOD_SELF_APPROVAL" };
  if (input.priorActors.has(me)) return { allowed: false, onBehalfOf: null, reason: "SOD_PRIOR_STEP" };

  const ctx = {
    scope:
      input.step.scopeType === "global"
        ? undefined
        : { type: input.step.scopeType as never, id: input.step.scopeId },
    resource: { createdBy: input.facts.createdBy, priorActors: [...input.priorActors] },
    amount: input.facts.amount,
    auth: input.auth,
  };

  const direct = evaluate(input.actorSubject, input.step.permission, ctx);
  if (direct.allowed) return { allowed: true, onBehalfOf: null, reason: null };
  // MFA problems are about the person acting, so delegation can't fix them.
  if (direct.reason === "MFA_REQUIRED" || direct.reason === "STEP_UP_REQUIRED" || direct.reason === "PIN_REQUIRED") {
    return { allowed: false, onBehalfOf: null, reason: direct.reason };
  }

  for (const d of input.delegators) {
    if (d.permission && d.permission !== input.step.permission) continue;
    const delegatorId = d.subject.constituentId;
    if (delegatorId === input.facts.createdBy || input.priorActors.has(delegatorId)) continue;
    const viaDelegation = evaluate(d.subject, input.step.permission, ctx);
    if (viaDelegation.allowed) return { allowed: true, onBehalfOf: delegatorId, reason: null };
  }
  return { allowed: false, onBehalfOf: null, reason: direct.reason ?? "NO_GRANT" };
}

function priorActorsOf(instance: InstanceRow, decisions: DecisionRow[]): Set<string> {
  const s = new Set<string>([instance.submittedBy]);
  const createdBy = (instance.facts as WorkflowFacts).createdBy;
  if (createdBy) s.add(createdBy);
  for (const d of decisions) {
    s.add(d.decidedBy);
    if (d.onBehalfOf) s.add(d.onBehalfOf);
  }
  return s;
}

async function delegatorSubjectsFor(actorId: string, db: Tx | typeof dbClient.db) {
  const delegations = await activeDelegationsFor(actorId, db);
  return Promise.all(
    delegations.map(async (d) => ({ subject: await loadSubject(d.delegatorId, undefined, db), permission: d.permission })),
  );
}

// ─── Submit ─────────────────────────────────────────────────────────────────

export interface SubmitInput {
  docType: string;
  resource: { type?: string; id: string };
  facts: Omit<WorkflowFacts, "createdBy"> & { createdBy?: string };
  actor: Actor;
  request?: RequestContext;
}

export async function submitForApproval(
  input: SubmitInput,
  tx?: Tx,
): Promise<{ instance: InstanceRow; steps: StepRow[] }> {
  const submitter = userId(input.actor);
  const wf = getWorkflow(input.docType);
  if (!wf) throw new ApiError(`Unknown workflow "${input.docType}"`, 400);

  return inTx(tx, async (db) => {
    const policy = await getActivePolicy(input.docType, db);
    if (!policy) throw new ApiError(`No approval policy is active for ${wf.label}. Ask an administrator to set one up.`, 422, "NO_APPROVAL_POLICY");

    const facts: WorkflowFacts = { ...input.facts, createdBy: input.facts.createdBy ?? submitter };
    let resolved;
    try {
      resolved = resolveSteps(policy.rules as PolicyRules, facts);
    } catch (e) {
      if (e instanceof WorkflowRuleError) throw new ApiError(e.message, 422, "APPROVAL_RULES");
      throw e;
    }

    const now = new Date();
    const noSteps = resolved.length === 0;
    const [instance] = await db
      .insert(WorkflowInstances)
      .values({
        docType: input.docType,
        resourceType: input.resource.type ?? wf.resourceType,
        resourceId: input.resource.id,
        policyId: policy.id,
        facts,
        factsHash: hashFacts(facts),
        status: noSteps ? "APPROVED" : "PENDING",
        currentStep: 0,
        submittedBy: submitter,
        completedAt: noSteps ? now : null,
        outcomeReason: noSteps ? "no approval steps required by policy" : null,
      })
      .onConflictDoNothing()
      .returning();
    if (!instance) throw new ApiError("This item is already waiting for approval", 409, "ALREADY_PENDING");

    const steps = noSteps
      ? []
      : await db
          .insert(WorkflowSteps)
          .values(
            resolved.map((s, i) => ({
              instanceId: instance.id,
              stepIndex: s.stepIndex,
              name: s.name,
              permission: s.permission,
              scopeType: s.scopeType,
              scopeId: s.scopeId,
              minApprovers: s.minApprovers,
              requireStepUp: s.requireStepUp,
              slaHours: s.slaHours,
              status: i === 0 ? "ACTIVE" : "WAITING",
              activatedAt: i === 0 ? now : null,
              dueAt: i === 0 ? dueAt(s.slaHours, now) : null,
            })),
          )
          .returning();
    steps.sort((a, b) => a.stepIndex - b.stepIndex);

    await recordAuditEvent(db, {
      actor: input.actor,
      module: "core",
      action: "workflow.submitted",
      resource: { type: "workflow_instance", id: instance.id },
      after: { docType: input.docType, resourceId: input.resource.id, policyVersion: policy.version, steps: steps.map((s) => s.name), facts },
      request: input.request,
    });
    if (noSteps) {
      await publishCompleted(db, instance, input.actor);
    } else {
      await publishStepActivated(db, instance, steps[0], input.actor);
    }
    return { instance, steps };
  });
}

async function publishStepActivated(db: Tx, instance: InstanceRow, step: StepRow, actor: Actor) {
  await publishEvent(db, {
    type: "core.workflow.step_activated",
    aggregate: { type: "workflow_instance", id: instance.id },
    payload: {
      instanceId: instance.id,
      docType: instance.docType,
      resourceType: instance.resourceType,
      resourceId: instance.resourceId,
      stepId: step.id,
      stepName: step.name,
      permission: step.permission,
      scope: { type: step.scopeType, id: step.scopeId },
      dueAt: step.dueAt,
    },
    actor,
  });
}

async function publishCompleted(db: Tx, instance: InstanceRow, actor: Actor) {
  await publishEvent(db, {
    type: "core.workflow.completed",
    aggregate: { type: "workflow_instance", id: instance.id },
    payload: {
      instanceId: instance.id,
      docType: instance.docType,
      resourceType: instance.resourceType,
      resourceId: instance.resourceId,
      status: instance.status,
      reason: instance.outcomeReason,
    },
    actor,
  });
}

// ─── Decide ─────────────────────────────────────────────────────────────────

export interface DecideInput {
  instanceId: string;
  decision: Decision;
  comment?: string;
  /**
   * The record's facts as they are now. Pass them whenever the record can be
   * edited. If they differ from what was submitted, the request is
   * invalidated instead of approved.
   */
  currentFacts?: Omit<WorkflowFacts, "createdBy"> & { createdBy?: string };
  actor: Actor;
  auth?: SessionAuthState;
  request?: RequestContext;
}

export interface DecideOutcome {
  status: InstanceRow["status"];
  instance: InstanceRow;
  decidedStep: StepRow | null;
  nextStep: StepRow | null;
  onBehalfOf: string | null;
}

const DENIAL_CODES: Record<string, string> = {
  SOD_SELF_APPROVAL: "You can't approve your own request.",
  SOD_PRIOR_STEP: "You've already acted on this request, so someone else must take this step.",
  MFA_REQUIRED: "This needs two-step sign-in. Verify with your authenticator app to continue.",
  STEP_UP_REQUIRED: "For your security, confirm it's you with your authenticator app to continue.",
  PIN_REQUIRED: "Enter your approval PIN to continue.",
  OVER_APPROVAL_LIMIT: "This amount is above your approval limit.",
};

const DECISION_ACTIONS: Record<Decision, string> = {
  APPROVE: "workflow.approved",
  REJECT: "workflow.rejected",
  RETURN: "workflow.returned",
};

export async function decide(input: DecideInput, tx?: Tx): Promise<DecideOutcome> {
  const deciderId = userId(input.actor);
  if ((input.decision === "REJECT" || input.decision === "RETURN") && !input.comment?.trim()) {
    throw new ApiError("Please give a reason when rejecting or returning a request", 400);
  }

  return inTx(tx, async (db) => {
    const [instance] = await db
      .select()
      .from(WorkflowInstances)
      .where(eq(WorkflowInstances.id, input.instanceId))
      .for("update");
    if (!instance) throw new ApiError("Approval request not found", 404);
    if (instance.status !== "PENDING") {
      throw new ApiError(`This request is already ${instance.status.toLowerCase()}`, 409, "NOT_PENDING");
    }

    const storedFacts = instance.facts as WorkflowFacts;
    if (input.currentFacts) {
      const current: WorkflowFacts = { ...input.currentFacts, createdBy: input.currentFacts.createdBy ?? storedFacts.createdBy };
      if (hashFacts(current) !== instance.factsHash) {
        const invalidated = await finishInstance(db, instance, "INVALIDATED", "the item changed after it was submitted", input.actor);
        await recordAuditEvent(db, {
          actor: input.actor,
          module: "core",
          action: "workflow.invalidated",
          resource: { type: "workflow_instance", id: instance.id },
          before: storedFacts,
          after: current,
          request: input.request,
        });
        return { status: "INVALIDATED", instance: invalidated, decidedStep: null, nextStep: null, onBehalfOf: null };
      }
    }

    const steps = await db
      .select()
      .from(WorkflowSteps)
      .where(eq(WorkflowSteps.instanceId, instance.id))
      .orderBy(asc(WorkflowSteps.stepIndex));
    const step = steps.find((s) => s.stepIndex === instance.currentStep && s.status === "ACTIVE");
    if (!step) throw new ApiError("This request has no active approval step", 409);

    const decisions = await db.select().from(WorkflowDecisions).where(eq(WorkflowDecisions.instanceId, instance.id));
    const legacyRoles = input.actor.type === "USER" ? input.actor.legacyRoles : undefined;
    const eligibility = checkEligibility({
      actorSubject: await loadSubject(deciderId, legacyRoles, db),
      delegators: await delegatorSubjectsFor(deciderId, db),
      step,
      facts: storedFacts,
      priorActors: priorActorsOf(instance, decisions),
      auth: input.auth,
    });
    if (!eligibility.allowed) {
      const reason = eligibility.reason ?? "NO_GRANT";
      throw new ApiError(DENIAL_CODES[reason] ?? `You can't act on this step (${reason}).`, 403, reason);
    }
    if (step.requireStepUp) {
      const needs = input.auth ? stepUpDenial(input.auth, step.permission, DEFAULT_STEP_UP_SECONDS) : "STEP_UP_REQUIRED";
      if (needs) throw new ApiError(DENIAL_CODES[needs], 403, needs);
    }

    const [decisionRow] = await db
      .insert(WorkflowDecisions)
      .values({
        instanceId: instance.id,
        stepId: step.id,
        decidedBy: deciderId,
        onBehalfOf: eligibility.onBehalfOf,
        decision: input.decision,
        comment: input.comment?.trim() || null,
      })
      .onConflictDoNothing()
      .returning();
    if (!decisionRow) throw new ApiError(DENIAL_CODES.SOD_PRIOR_STEP, 403, "SOD_PRIOR_STEP");

    await recordAuditEvent(db, {
      actor: input.actor,
      module: "core",
      action: DECISION_ACTIONS[input.decision],
      resource: { type: "workflow_instance", id: instance.id },
      after: { step: step.name, decision: input.decision, comment: decisionRow.comment, onBehalfOf: eligibility.onBehalfOf },
      request: input.request,
    });

    const now = new Date();
    if (input.decision !== "APPROVE") {
      const status = input.decision === "REJECT" ? "REJECTED" : "RETURNED";
      await db.update(WorkflowSteps).set({ status, completedAt: now }).where(eq(WorkflowSteps.id, step.id));
      const done = await finishInstance(db, instance, status, decisionRow.comment, input.actor);
      return { status, instance: done, decidedStep: { ...step, status, completedAt: now }, nextStep: null, onBehalfOf: eligibility.onBehalfOf };
    }

    const approvals = decisions.filter((d) => d.stepId === step.id && d.decision === "APPROVE").length + 1;
    if (approvals < step.minApprovers) {
      return { status: "PENDING", instance, decidedStep: step, nextStep: null, onBehalfOf: eligibility.onBehalfOf };
    }

    const [completedStep] = await db
      .update(WorkflowSteps)
      .set({ status: "APPROVED", completedAt: now })
      .where(eq(WorkflowSteps.id, step.id))
      .returning();
    const next = steps.find((s) => s.stepIndex === step.stepIndex + 1);
    if (!next) {
      const done = await finishInstance(db, instance, "APPROVED", null, input.actor);
      return { status: "APPROVED", instance: done, decidedStep: completedStep, nextStep: null, onBehalfOf: eligibility.onBehalfOf };
    }

    const [activated] = await db
      .update(WorkflowSteps)
      .set({ status: "ACTIVE", activatedAt: now, dueAt: dueAt(next.slaHours, now) })
      .where(eq(WorkflowSteps.id, next.id))
      .returning();
    const [moved] = await db
      .update(WorkflowInstances)
      .set({ currentStep: next.stepIndex })
      .where(eq(WorkflowInstances.id, instance.id))
      .returning();
    await publishStepActivated(db, moved, activated, input.actor);
    return { status: "PENDING", instance: moved, decidedStep: completedStep, nextStep: activated, onBehalfOf: eligibility.onBehalfOf };
  });
}

async function finishInstance(
  db: Tx,
  instance: InstanceRow,
  status: "APPROVED" | "REJECTED" | "RETURNED" | "CANCELLED" | "INVALIDATED",
  reason: string | null,
  actor: Actor,
): Promise<InstanceRow> {
  const now = new Date();
  if (status !== "APPROVED") {
    await db
      .update(WorkflowSteps)
      .set({ status: "CANCELLED", completedAt: now })
      .where(and(eq(WorkflowSteps.instanceId, instance.id), inArray(WorkflowSteps.status, ["ACTIVE", "WAITING"])));
  }
  const [done] = await db
    .update(WorkflowInstances)
    .set({ status, completedAt: now, outcomeReason: reason })
    .where(eq(WorkflowInstances.id, instance.id))
    .returning();
  await publishCompleted(db, done, actor);
  return done;
}

// ─── Cancel ─────────────────────────────────────────────────────────────────

/** The submitter withdraws a pending request. */
export async function cancelApproval(
  instanceId: string,
  reason: string,
  actor: Actor,
  request?: RequestContext,
  tx?: Tx,
): Promise<InstanceRow> {
  const by = userId(actor);
  if (!reason.trim()) throw new ApiError("A reason is required", 400);
  return inTx(tx, async (db) => {
    const [instance] = await db.select().from(WorkflowInstances).where(eq(WorkflowInstances.id, instanceId)).for("update");
    if (!instance) throw new ApiError("Approval request not found", 404);
    if (instance.submittedBy !== by) throw new ApiError("Only the person who submitted this can withdraw it", 403);
    if (instance.status !== "PENDING") throw new ApiError(`This request is already ${instance.status.toLowerCase()}`, 409, "NOT_PENDING");
    const done = await finishInstance(db, instance, "CANCELLED", reason, actor);
    await recordAuditEvent(db, {
      actor,
      module: "core",
      action: "workflow.cancelled",
      resource: { type: "workflow_instance", id: instanceId },
      reason,
      request,
    });
    return done;
  });
}

// ─── Reading ────────────────────────────────────────────────────────────────

export interface InstanceDetail {
  instance: InstanceRow;
  steps: StepRow[];
  decisions: DecisionRow[];
}

export async function getInstanceDetail(instanceId: string): Promise<InstanceDetail | null> {
  const db = dbClient.db;
  const [instance] = await db.select().from(WorkflowInstances).where(eq(WorkflowInstances.id, instanceId));
  if (!instance) return null;
  const [steps, decisions] = await Promise.all([
    db.select().from(WorkflowSteps).where(eq(WorkflowSteps.instanceId, instanceId)).orderBy(asc(WorkflowSteps.stepIndex)),
    db.select().from(WorkflowDecisions).where(eq(WorkflowDecisions.instanceId, instanceId)).orderBy(asc(WorkflowDecisions.decidedAt)),
  ]);
  return { instance, steps, decisions };
}

/** The most recent approval request for a document (any status), or null if it was never submitted. */
export async function latestInstanceFor(docType: string, resourceId: string, db: DbOrTx = dbClient.db): Promise<InstanceDetail | null> {
  const [instance] = await db
    .select()
    .from(WorkflowInstances)
    .where(and(eq(WorkflowInstances.docType, docType), eq(WorkflowInstances.resourceId, resourceId)))
    .orderBy(desc(WorkflowInstances.submittedAt))
    .limit(1);
  if (!instance) return null;
  const [steps, decisions] = await Promise.all([
    db.select().from(WorkflowSteps).where(eq(WorkflowSteps.instanceId, instance.id)).orderBy(asc(WorkflowSteps.stepIndex)),
    db.select().from(WorkflowDecisions).where(eq(WorkflowDecisions.instanceId, instance.id)).orderBy(asc(WorkflowDecisions.decidedAt)),
  ]);
  return { instance, steps, decisions };
}

/** True when `actor` may view the request: a participant or an eligible approver. */
export async function canViewInstance(detail: InstanceDetail, actor: Actor): Promise<boolean> {
  if (actor.type !== "USER") return true;
  const me = actor.constituentId;
  if (detail.instance.submittedBy === me || (detail.instance.facts as WorkflowFacts).createdBy === me) return true;
  if (detail.decisions.some((d) => d.decidedBy === me || d.onBehalfOf === me)) return true;
  const active = detail.steps.find((s) => s.status === "ACTIVE");
  if (!active) return false;
  const e = checkEligibility({
    actorSubject: await loadSubject(me, actor.legacyRoles),
    delegators: await delegatorSubjectsFor(me, dbClient.db),
    step: active,
    facts: detail.instance.facts as WorkflowFacts,
    priorActors: priorActorsOf(detail.instance, detail.decisions),
  });
  return e.allowed;
}

export interface Task {
  instance: InstanceRow;
  step: StepRow;
  onBehalfOf: string | null;
}

/** "My approvals": active steps the actor can decide now, directly or as a delegate. */
export async function listMyTasks(actor: Actor, limit = 100): Promise<Task[]> {
  const me = userId(actor);
  const db = dbClient.db;
  const actorSubject = await loadSubject(me, actor.type === "USER" ? actor.legacyRoles : undefined);
  const delegators = await delegatorSubjectsFor(me, db);

  const permissions = new Set<string>();
  const collect = (s: Subject, filter: string | null) => {
    for (const g of s.grants) for (const p of getRole(g.role)?.permissions ?? []) if (!filter || filter === p) permissions.add(p);
  };
  collect(actorSubject, null);
  delegators.forEach((d) => collect(d.subject, d.permission));
  if (permissions.size === 0) return [];

  const rows = await db
    .select({ step: WorkflowSteps, instance: WorkflowInstances })
    .from(WorkflowSteps)
    .innerJoin(WorkflowInstances, eq(WorkflowSteps.instanceId, WorkflowInstances.id))
    .where(
      and(
        eq(WorkflowSteps.status, "ACTIVE"),
        eq(WorkflowInstances.status, "PENDING"),
        inArray(WorkflowSteps.permission, [...permissions]),
      ),
    )
    .orderBy(sql`${WorkflowSteps.dueAt} ASC NULLS LAST`, asc(WorkflowSteps.activatedAt))
    .limit(500);
  if (rows.length === 0) return [];

  const decisions = await db
    .select()
    .from(WorkflowDecisions)
    .where(inArray(WorkflowDecisions.instanceId, [...new Set(rows.map((r) => r.instance.id))]));
  const byInstance = new Map<string, DecisionRow[]>();
  for (const d of decisions) byInstance.set(d.instanceId, [...(byInstance.get(d.instanceId) ?? []), d]);

  const tasks: Task[] = [];
  for (const r of rows) {
    const e = checkEligibility({
      actorSubject,
      delegators,
      step: r.step,
      facts: r.instance.facts as WorkflowFacts,
      priorActors: priorActorsOf(r.instance, byInstance.get(r.instance.id) ?? []),
    });
    if (e.allowed) tasks.push({ instance: r.instance, step: r.step, onBehalfOf: e.onBehalfOf });
    if (tasks.length >= limit) break;
  }
  return tasks;
}

// ─── Escalation ─────────────────────────────────────────────────────────────

/** Flags active steps past their SLA and emits `core.workflow.step_overdue`. */
export async function escalateOverdueSteps(): Promise<number> {
  const actor = systemActor("workflow-escalation");
  return dbClient.db.transaction(async (tx) => {
    // Claim rows with SKIP LOCKED so parallel workers never double-escalate.
    // (Raw SQL: Drizzle schema-qualifies `FOR UPDATE OF`, which Postgres rejects.)
    const claimed = await tx.execute<{ id: string }>(sql`
      SELECT s.id FROM core.workflow_steps s
      WHERE s.status = 'ACTIVE' AND s.escalated_at IS NULL AND s.due_at < now()
      ORDER BY s.due_at
      LIMIT 200
      FOR UPDATE OF s SKIP LOCKED`);
    if (claimed.length === 0) return 0;
    const overdue = await tx
      .select({ step: WorkflowSteps, instance: WorkflowInstances })
      .from(WorkflowSteps)
      .innerJoin(WorkflowInstances, eq(WorkflowSteps.instanceId, WorkflowInstances.id))
      .where(and(inArray(WorkflowSteps.id, claimed.map((r) => r.id)), isNull(WorkflowSteps.escalatedAt), lt(WorkflowSteps.dueAt, new Date())));
    for (const { step, instance } of overdue) {
      await tx.update(WorkflowSteps).set({ escalatedAt: new Date() }).where(eq(WorkflowSteps.id, step.id));
      await recordAuditEvent(tx, {
        actor,
        module: "core",
        action: "workflow.step_overdue",
        resource: { type: "workflow_instance", id: instance.id },
        metadata: { step: step.name, dueAt: step.dueAt },
      });
      await publishEvent(tx, {
        type: "core.workflow.step_overdue",
        aggregate: { type: "workflow_instance", id: instance.id },
        payload: {
          instanceId: instance.id,
          docType: instance.docType,
          resourceId: instance.resourceId,
          stepId: step.id,
          stepName: step.name,
          permission: step.permission,
          scope: { type: step.scopeType, id: step.scopeId },
          dueAt: step.dueAt,
        },
        actor,
      });
    }
    return overdue.length;
  });
}
