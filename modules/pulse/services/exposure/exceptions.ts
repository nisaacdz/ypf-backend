/**
 * Exceptions to fixing: accepting a risk for a while (reason, what reduces it meanwhile, expiry; the lead, never the
 * finding's owner, with the approval PIN) and marking a scanner mistake a false positive (that fingerprint only).
 * The router enforces the permission and the "not the owner" rule; the service repeats the owner check as a backstop.
 */
import { and, eq, isNull } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseFindings, PulseRiskAcceptances } from "../../db/schema/exposure";
import { clearFindingAlerts } from "./alerts";
import { DAY_MS, OPEN_STATUSES, addEvent, audit, db, refOf, type Caller, type Viewer } from "./common";
import { loadFinding } from "./findings";
import { redactText } from "./redact";
import { dueFrom, getSla } from "./sla";

export async function acceptRisk(caller: Caller, v: Viewer, id: string, input: { reason: string; control: string; days: number }) {
  const { f } = await loadFinding(v, id);
  if (f.ownerId === caller.actor.constituentId) throw new ApiError("You own this finding, so someone else must accept the risk.", 403, "SOD_SELF_APPROVAL");
  if (!OPEN_STATUSES.includes(f.status as never)) throw new ApiError("Only an open finding can have its risk accepted.", 409);
  if (f.severity === "critical") throw new ApiError("Critical risks also need the Executive Director. Fix it, or ask them to decide outside Pulse.", 422, "CRITICAL_NEEDS_ED");
  if (f.kind === "secret") throw new ApiError("A leaked secret can't be accepted: rotate it.", 422, "SECRET_ROTATE");
  const reason = input.reason.trim();
  const control = input.control.trim();
  if (reason.length < 10 || control.length < 5) throw new ApiError("Give the reason and what reduces the risk meanwhile.", 422);
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 180) throw new ApiError("Risk acceptance lasts at most 180 days.", 422);
  const expiresAt = new Date(Date.now() + input.days * DAY_MS);
  await db().transaction(async (tx) => {
    await tx.insert(PulseRiskAcceptances).values({ findingId: id, reason: redactText(reason, 1000), control: redactText(control, 1000), expiresAt, approvedBy: caller.actor.constituentId });
    await tx.update(PulseFindings).set({ status: "risk_accepted", updatedAt: new Date() }).where(eq(PulseFindings.id, id));
    await addEvent(tx, id, caller.actor.constituentId, "risk", `Risk accepted for ${input.days} days: ${redactText(reason, 300)}`);
    await audit(tx, caller, "finding.risk_accepted", { type: "pulse_finding", id }, { metadata: { ref: refOf(f.refNo), days: input.days, severity: f.severity }, reason });
  });
  await clearFindingAlerts(id, "Risk accepted");
  return { expiresAt: expiresAt.toISOString() };
}

/** Lifts an accepted risk early: the finding is open again with a fresh deadline. */
export async function revokeRisk(caller: Caller, v: Viewer, id: string, note: string) {
  const { f } = await loadFinding(v, id);
  if (f.status !== "risk_accepted") throw new ApiError("No risk is accepted on this finding.", 409);
  const sla = await getSla();
  await db().transaction(async (tx) => {
    await tx.update(PulseRiskAcceptances).set({ revokedAt: new Date(), revokedNote: note }).where(and(eq(PulseRiskAcceptances.findingId, id), isNull(PulseRiskAcceptances.revokedAt)));
    await tx.update(PulseFindings).set({ status: "open", dueAt: dueFrom(sla.days, f.severity as import("./common").Severity), escalatedAt: null, remindedOn: null, updatedAt: new Date() }).where(eq(PulseFindings.id, id));
    await addEvent(tx, id, caller.actor.constituentId, "risk", `Accepted risk lifted: ${redactText(note, 300)}`);
    await audit(tx, caller, "finding.risk_revoked", { type: "pulse_finding", id }, { metadata: { ref: refOf(f.refNo) }, reason: note });
  });
}

export async function markFalsePositive(caller: Caller, v: Viewer, id: string, reason: string) {
  const { f } = await loadFinding(v, id);
  if (f.ownerId === caller.actor.constituentId) throw new ApiError("You own this finding, so someone else must mark it.", 403, "SOD_SELF_APPROVAL");
  if (f.status === "closed" || f.status === "false_positive") throw new ApiError("It's already closed.", 409);
  if (reason.trim().length < 10) throw new ApiError("Explain why it isn't a real problem.", 422);
  await db().transaction(async (tx) => {
    await tx.update(PulseRiskAcceptances).set({ revokedAt: new Date(), revokedNote: "Marked a false positive" }).where(and(eq(PulseRiskAcceptances.findingId, id), isNull(PulseRiskAcceptances.revokedAt)));
    await tx.update(PulseFindings).set({ status: "false_positive", fpReason: redactText(reason, 1000), fpBy: caller.actor.constituentId, fpAt: new Date(), closedAt: new Date(), updatedAt: new Date() }).where(eq(PulseFindings.id, id));
    await addEvent(tx, id, caller.actor.constituentId, "false_positive", `False positive: ${redactText(reason, 300)}`);
    await audit(tx, caller, "finding.false_positive", { type: "pulse_finding", id }, { metadata: { ref: refOf(f.refNo), fingerprint: f.fingerprint.slice(0, 12) }, reason });
  });
  await clearFindingAlerts(id, "Marked a false positive");
}
