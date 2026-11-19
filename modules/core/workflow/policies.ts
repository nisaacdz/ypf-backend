/**
 * Approval policies (Delegation-of-Authority matrices): versioned drafts,
 * activated by a *different* person than the one who wrote them (dual
 * control). Every change is audited.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { ApprovalPolicies } from "../db/schema";
import type { DbOrTx } from "../db/types";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { publishEvent } from "../events/eventBus";
import { getPermission } from "../policy/registry";
import { getWorkflow } from "./registry";
import { PolicyRulesSchema, type PolicyRules } from "./rules";

export type ApprovalPolicyRow = typeof ApprovalPolicies.$inferSelect;

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("Approval policies are managed by people", 400);
  return actor.constituentId;
}

/** Validates the rules against the schema and the permission registry. */
export function validateRules(raw: unknown): PolicyRules {
  const parsed = PolicyRulesSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(`Invalid approval rules: ${parsed.error.issues[0]?.message ?? "invalid"}`, 400);
  }
  for (const band of parsed.data.bands) {
    for (const step of band.steps) {
      if (!getPermission(step.permission)) {
        throw new ApiError(`Step "${step.name}" uses unknown permission "${step.permission}"`, 400);
      }
    }
  }
  return parsed.data;
}

export async function createPolicyDraft(
  input: { docType: string; rules: unknown; note?: string },
  actor: Actor,
  request?: RequestContext,
): Promise<ApprovalPolicyRow> {
  const by = requireUser(actor);
  if (!getWorkflow(input.docType)) throw new ApiError(`Unknown workflow "${input.docType}"`, 400);
  const rules = validateRules(input.rules);

  return dbClient.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('core.approval_policies'), hashtext(${input.docType}))`);
    const [{ max }] = await tx
      .select({ max: sql<number>`coalesce(max(${ApprovalPolicies.version}), 0)::int` })
      .from(ApprovalPolicies)
      .where(eq(ApprovalPolicies.docType, input.docType));
    const [row] = await tx
      .insert(ApprovalPolicies)
      .values({
        docType: input.docType,
        version: max + 1,
        rules,
        status: "DRAFT",
        note: input.note ?? null,
        createdBy: by,
      })
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "approval_policy.drafted",
      resource: { type: "approval_policy", id: row.id },
      after: row,
      request,
    });
    return row;
  });
}

/**
 * Activates a draft and retires the previous active version. The activator
 * must not be the author. In-flight requests keep the version they were
 * submitted under.
 */
export async function activatePolicy(
  policyId: string,
  actor: Actor,
  request?: RequestContext,
): Promise<ApprovalPolicyRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const [draft] = await tx
      .select()
      .from(ApprovalPolicies)
      .where(eq(ApprovalPolicies.id, policyId))
      .for("update");
    if (!draft) throw new ApiError("Approval policy not found", 404);
    if (draft.status !== "DRAFT") throw new ApiError(`Only drafts can be activated (this one is ${draft.status})`, 409);
    if (draft.createdBy === by) {
      throw new ApiError("A different person must activate an approval policy than the one who wrote it", 403, "SOD_SELF_APPROVAL");
    }
    validateRules(draft.rules); // permissions may have changed since drafting

    const retired = await tx
      .update(ApprovalPolicies)
      .set({ status: "RETIRED", retiredAt: new Date() })
      .where(and(eq(ApprovalPolicies.docType, draft.docType), eq(ApprovalPolicies.status, "ACTIVE")))
      .returning({ id: ApprovalPolicies.id, version: ApprovalPolicies.version });
    const [active] = await tx
      .update(ApprovalPolicies)
      .set({ status: "ACTIVE", activatedBy: by, activatedAt: new Date() })
      .where(eq(ApprovalPolicies.id, policyId))
      .returning();

    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "approval_policy.activated",
      resource: { type: "approval_policy", id: policyId },
      after: active,
      metadata: { docType: draft.docType, version: draft.version, retired },
      request,
    });
    await publishEvent(tx, {
      type: "core.approval_policy.activated",
      aggregate: { type: "approval_policy", id: policyId },
      payload: { docType: draft.docType, version: draft.version },
      actor,
    });
    return active;
  });
}

export async function getActivePolicy(docType: string, db: DbOrTx = dbClient.db): Promise<ApprovalPolicyRow | null> {
  const [row] = await db
    .select()
    .from(ApprovalPolicies)
    .where(and(eq(ApprovalPolicies.docType, docType), eq(ApprovalPolicies.status, "ACTIVE")));
  return row ?? null;
}

export async function listPolicies(docType?: string): Promise<ApprovalPolicyRow[]> {
  return dbClient.db
    .select()
    .from(ApprovalPolicies)
    .where(docType ? eq(ApprovalPolicies.docType, docType) : undefined)
    .orderBy(ApprovalPolicies.docType, desc(ApprovalPolicies.version))
    .limit(200);
}
