/**
 * The daily sweep (FX-2): reminders before a deadline, escalation once it passes, and the end of accepted risks.
 * Escalation raises an alert through the alert hub and tells the lead; each finding is escalated once.
 */
import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { PulseAssets, PulseFindings, PulseRiskAcceptances } from "../../db/schema/exposure";
import { raiseOverdueAlert } from "./alerts";
import { DAY_MS, addEvent, audit, db, refOf } from "./common";
import { tellLeads, tellOwner } from "./notify";
import { dueFrom, getSla } from "./sla";

export async function slaSweep(now = new Date()) {
  const out = { escalated: 0, reminded: 0, riskExpired: 0 };
  const today = now.toISOString().slice(0, 10);
  const live = inArray(PulseFindings.status, ["open", "in_progress"]);

  const overdue = await db().select({ f: PulseFindings, asset: PulseAssets.name }).from(PulseFindings).innerJoin(PulseAssets, eq(PulseAssets.id, PulseFindings.assetId)).where(and(live, lt(PulseFindings.dueAt, now), isNull(PulseFindings.escalatedAt)));
  for (const { f, asset } of overdue) {
    const late = Math.max(1, Math.ceil((now.getTime() - f.dueAt.getTime()) / DAY_MS));
    await db().transaction(async (tx) => {
      await tx.update(PulseFindings).set({ escalatedAt: now }).where(eq(PulseFindings.id, f.id));
      await addEvent(tx, f.id, null, "overdue", `Past the deadline by ${late} day${late > 1 ? "s" : ""}: the owner and the lead were told`);
    });
    await raiseOverdueAlert({ id: f.id, refNo: f.refNo, title: f.title, severity: f.severity, assetName: asset }, late);
    await tellOwner(f.ownerId, f, `is ${late} day${late > 1 ? "s" : ""} past its deadline`, "bad", `exposure-overdue:${f.id}`);
    await tellLeads(f, "is overdue", `${f.severity} on ${asset}, ${late} day${late > 1 ? "s" : ""} late.`, `exposure-overdue-lead:${f.id}`, f.ownerId);
    out.escalated++;
  }

  const soon = await db().select().from(PulseFindings).where(and(live, gte(PulseFindings.dueAt, now), lt(PulseFindings.dueAt, new Date(now.getTime() + 2 * DAY_MS)), sql`${PulseFindings.remindedOn} IS DISTINCT FROM ${today}`));
  for (const f of soon) {
    const left = Math.max(0, Math.ceil((f.dueAt.getTime() - now.getTime()) / DAY_MS));
    await db().transaction(async (tx) => {
      await tx.update(PulseFindings).set({ remindedOn: today }).where(eq(PulseFindings.id, f.id));
      await addEvent(tx, f.id, null, "reminder", `Reminder: due ${left <= 0 ? "today" : left === 1 ? "tomorrow" : `in ${left} days`}`);
    });
    await tellOwner(f.ownerId, f, left <= 0 ? "is due today" : left === 1 ? "is due tomorrow" : `is due in ${left} days`, "warn", `exposure-remind:${f.id}:${today}`);
    out.reminded++;
  }

  const expired = await db().select({ a: PulseRiskAcceptances, f: PulseFindings }).from(PulseRiskAcceptances).innerJoin(PulseFindings, eq(PulseFindings.id, PulseRiskAcceptances.findingId)).where(and(isNull(PulseRiskAcceptances.revokedAt), lt(PulseRiskAcceptances.expiresAt, now), eq(PulseFindings.status, "risk_accepted")));
  const sla = expired.length ? (await getSla()).days : null;
  for (const { a, f } of expired) {
    await db().transaction(async (tx) => {
      await tx.update(PulseRiskAcceptances).set({ revokedAt: now, revokedNote: "Expired" }).where(eq(PulseRiskAcceptances.id, a.id));
      await tx.update(PulseFindings).set({ status: "open", dueAt: dueFrom(sla!, f.severity as import("./common").Severity, now), escalatedAt: null, remindedOn: null, updatedAt: now }).where(eq(PulseFindings.id, f.id));
      await addEvent(tx, f.id, null, "risk", "The accepted risk expired: it is open again with a fresh deadline");
      await audit(tx, { system: true }, "finding.risk_expired", { type: "pulse_finding", id: f.id }, { metadata: { ref: refOf(f.refNo) } });
    });
    await tellOwner(f.ownerId, f, "accepted risk expired: it is open again", "warn", `exposure-risk-expired:${a.id}`);
    out.riskExpired++;
  }
  return out;
}
