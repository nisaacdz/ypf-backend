/**
 * Who hears about an alert and when. A critical or high alert pages the person on call; if nobody
 * acknowledges, it goes to the backup (15 min for critical, 30 for high) and then to the lead
 * (30 / 60 min). Pages go by email, and by SMS for critical. Everyone else with the right role sees
 * the alert in their notifications and task list (see sources.ts).
 */
import { and, eq, inArray, lt } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import variables from "@/configs/env";
import schema from "@/db/schema";
import { sendEmail } from "@/shared/utils/email";
import { sendSms } from "@/shared/utils/sms";
import { activeRoleHolders } from "@/modules/core/public";
import { onCallNow } from "../alertHub";
import { PulseRoles } from "../../policies";
import { PulseAlertNotes, PulseAlerts } from "../../db/schema/security";
import { MIN, SYSTEM, auditPulse, namesOf } from "./common";

type AlertRow = typeof PulseAlerts.$inferSelect;
/** Minutes without an acknowledgement before the alert moves to the backup, then to the lead. */
const ESCALATE_AFTER: Record<string, [number, number]> = { critical: [15, 30], high: [30, 60] };

async function leads(): Promise<string[]> {
  return activeRoleHolders(PulseRoles.LEAD);
}

async function target(level: 0 | 1 | 2): Promise<string[]> {
  if (level === 2) return leads();
  const rota = await onCallNow();
  const pick = level === 0 ? rota?.primaryId : rota?.backupId;
  if (pick) return [pick];
  // No rota registered or nobody set: the lead hears about it directly, so a gap in the rota never hides an alert.
  return level === 0 ? leads() : [];
}

async function deliver(ids: string[], alert: AlertRow, why: string): Promise<void> {
  if (ids.length === 0 || variables.app.environment === "test") return;
  const people = await dbClient.db.select({ email: schema.Constituents.email, phone: schema.Constituents.phone }).from(schema.Constituents).where(inArray(schema.Constituents.id, ids));
  const subject = `[Pulse ${alert.severity}] ${alert.title}`;
  const body = `<p>${why}</p><p><strong>${alert.title}</strong></p><p>${alert.summary || ""}</p><p>Open YPF Pulse to acknowledge it.</p>`;
  for (const p of people) {
    if (p.email) await sendEmail(p.email, subject, body).catch((err) => logger.warn({ err }, "Pulse alert email failed"));
    if (alert.severity === "critical" && p.phone) await sendSms(p.phone, `YPF Pulse CRITICAL: ${alert.title}. Open Pulse to acknowledge.`, { event: "pulseAlert" }).catch(() => false);
  }
}

async function page(alert: AlertRow, level: 0 | 1 | 2): Promise<void> {
  const ids = await target(level);
  if (ids.length === 0) return;
  const [row] = await dbClient.db
    .update(PulseAlerts)
    .set({ paged: [...new Set([...alert.paged, ...ids])], escalationLevel: level, ...(level > 0 ? { escalatedAt: new Date() } : {}) })
    .where(eq(PulseAlerts.id, alert.id))
    .returning();
  if (level > 0) {
    const names = await namesOf(ids);
    await dbClient.db.insert(PulseAlertNotes).values({ alertId: alert.id, by: null, text: `Nobody acknowledged it in time, so it went to ${ids.map((i) => names[i] ?? "someone").join(", ")} (${level === 1 ? "backup" : "lead"}).` });
    await auditPulse(dbClient.db, SYSTEM, "alert.escalated", { type: "alert", id: alert.id }, { metadata: { level, to: ids } });
  }
  await deliver(ids, row ?? alert, level === 0 ? "You are on call and this needs a person." : "Nobody has acknowledged this alert, so it has been escalated to you.");
}

/** Called for every newly created alert. Low and medium alerts only show in the app; high and critical page someone. */
export async function pageForNewAlert(alert: AlertRow): Promise<void> {
  if (alert.severity !== "critical" && alert.severity !== "high") return;
  try {
    await page(alert, 0);
  } catch (err) {
    logger.warn({ err, alert: alert.id }, "Pulse could not page for a new alert");
  }
}

/** Run every minute: move unacknowledged critical/high alerts up the chain. Returns how many were escalated. */
export async function escalateDue(now = new Date()): Promise<number> {
  const open = await dbClient.db
    .select()
    .from(PulseAlerts)
    .where(and(eq(PulseAlerts.status, "new"), inArray(PulseAlerts.severity, ["critical", "high"]), lt(PulseAlerts.escalationLevel, 2)));
  let n = 0;
  for (const a of open) {
    const [toBackup, toLead] = ESCALATE_AFTER[a.severity];
    const waited = (now.getTime() - a.firstAt.getTime()) / MIN;
    const want: 0 | 1 | 2 = waited >= toLead ? 2 : waited >= toBackup ? 1 : 0;
    if (want > a.escalationLevel) {
      await page(a, want);
      n++;
    }
  }
  return n;
}
