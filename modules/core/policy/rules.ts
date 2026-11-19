/**
 * Attribute-based rules attached to permissions. A rule returns null to allow,
 * or a machine-readable denial code.
 */
import { compareDecimal, isDecimalString } from "./decimal";
import type { Grant, PolicyContext, Subject } from "./engine";

export type PolicyRule = (args: {
  subject: Subject;
  grant: Grant;
  ctx: PolicyContext;
}) => string | null;

/** SoD: you can't act on something you created (approve your own claim, etc.). */
export function notCreator(): PolicyRule {
  return ({ subject, ctx }) => {
    const creator = ctx.resource?.createdBy;
    return creator && creator === subject.constituentId ? "SOD_SELF_APPROVAL" : null;
  };
}

/**
 * SoD: you can't act if you already took one of the listed earlier steps
 * (e.g. the payment preparer or approver can't also release the batch).
 */
export function notPriorActor(field = "priorActors"): PolicyRule {
  return ({ subject, ctx }) => {
    const prior = ctx.resource?.[field];
    return Array.isArray(prior) && prior.includes(subject.constituentId)
      ? "SOD_PRIOR_STEP"
      : null;
  };
}

/**
 * Amount must be ≤ the grant's `approvalLimit` attribute, in the same currency.
 * A grant without a limit can't approve amounts at all. Limits are always explicit.
 */
export function withinApprovalLimit(attribute = "approvalLimit"): PolicyRule {
  return ({ grant, ctx }) => {
    if (!ctx.amount) return "AMOUNT_REQUIRED";
    const limit = grant.attributes[attribute];
    const currency = grant.attributes.currency;
    if (!isDecimalString(limit)) return "NO_APPROVAL_LIMIT";
    if (typeof currency !== "string" || currency !== ctx.amount.currency) {
      return "CURRENCY_MISMATCH";
    }
    if (!isDecimalString(ctx.amount.value)) return "INVALID_AMOUNT";
    return compareDecimal(ctx.amount.value, limit) <= 0 ? null : "OVER_APPROVAL_LIMIT";
  };
}
