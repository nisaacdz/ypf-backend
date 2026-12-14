/**
 * The alert store: where every Pulse alert lives (detection rules and, through the alert hub, health checks,
 * credits and jobs). De-duplicates by dedupeKey, keeps a count, never lowers a severity, and records who
 * acknowledged, noted and closed it. Paging and escalation are in alertRouting.ts.
 */
import { and, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { Actor, RequestContext } from "@/modules/core/public";
import { findRunbook, registerAlertSink, type AlertKind, type AlertSeverity, type RaiseAlertInput } from "../alertHub";
import { PulseActions, PulseAlertNotes, PulseAlerts, PulseRules } from "../../db/schema/security";
import { DAY, SYSTEM, auditPulse, iso, namesOf, userId } from "./common";
import { pageForNewAlert } from "./alertRouting";
import { listActionRows } from "./blocks";

export type AlertRow = typeof PulseAlerts.$inferSelect;
export type Verdict = "true_positive" | "benign" | "false_positive";

const SECURITY_KINDS: AlertKind[] = ["attack", "finding", "device", "account"];
const RANK: Record<AlertSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const HEALTH_LABEL: Partial<Record<AlertKind, string>> = { service: "Down", credit: "Credit low", job: "Missed job", backup: "Backup", integrity: "Integrity check", expiry: "Expiring", other: "Health" };

export interface RaiseOptions extends RaiseAlertInput {
  ruleKey?: string;
}

/** Raises or updates the open alert with this dedupe key. Returns the alert and whether it is new. */
export async function raiseAlertRecord(input: RaiseOptions): Promise<{ alert: AlertRow; created: boolean }> {
  const kind = SECURITY_KINDS.includes(input.kind) ? "security" : "health";
  const now = new Date();
  const [row] = await dbClient.db
    .insert(PulseAlerts)
    .values({
      kind,
      alertKind: input.kind,
      ruleKey: input.ruleKey ?? null,
      dedupeKey: input.dedupeKey,
      title: input.title.slice(0, 200),
      severity: input.severity,
      subject: input.subject ? `${input.subject.id}` : "",
      subjectType: input.subject?.type ?? null,
      subjectId: input.subject?.id ?? null,
      serviceId: input.subject?.type === "service" ? input.subject.id : null,
      summary: (input.detail ?? "").slice(0, 2000),
      runbook: input.runbook ?? null,
      href: input.href ?? null,
      firstAt: now,
      lastAt: now,
    })
    .onConflictDoUpdate({
      target: PulseAlerts.dedupeKey,
      targetWhere: sql`status <> 'closed'`,
      set: {
        count: sql`${PulseAlerts.count} + 1`,
        lastAt: now,
        title: input.title.slice(0, 200),
        summary: (input.detail ?? "").slice(0, 2000),
        // A severity only ever goes up while the alert is open.
        severity: sql`CASE WHEN ${RANK[input.severity]} < (CASE ${PulseAlerts.severity} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END) THEN ${input.severity} ELSE ${PulseAlerts.severity} END`,
      },
    })
    .returning();
  // A row inserted just now has count 1 and first_at equal to last_at.
  const created = row.count === 1 && row.firstAt.getTime() === row.lastAt.getTime();
  if (created) {
    await auditPulse(dbClient.db, SYSTEM, "alert.raised", { type: "alert", id: row.id }, { metadata: { kind: row.kind, severity: row.severity, dedupeKey: row.dedupeKey, rule: row.ruleKey } });
    await pageForNewAlert(row);
  }
  return { alert: row, created };
}

/** The cause has cleared (a service recovered, a balance was topped up): close the open alert, saying so. */
export async function resolveAlertRecord(dedupeKey: string, note?: string): Promise<void> {
  const [row] = await dbClient.db
    .update(PulseAlerts)
    .set({ status: "closed", closedAt: new Date(), verdict: "true_positive" })
    .where(and(eq(PulseAlerts.dedupeKey, dedupeKey), ne(PulseAlerts.status, "closed")))
    .returning();
  if (!row) return;
  await dbClient.db.insert(PulseAlertNotes).values({ alertId: row.id, by: null, text: note?.trim() || "The cause cleared, so this alert closed itself." });
  await auditPulse(dbClient.db, SYSTEM, "alert.resolved", { type: "alert", id: row.id }, { metadata: { dedupeKey } });
}

/** Wired once when the module loads: the hub's `raiseAlert` / `resolveAlert` land here. */
export function registerDefenceAlertSink(): void {
  registerAlertSink({
    raise: async (input) => void (await raiseAlertRecord(input)),
    resolve: resolveAlertRecord,
  });
}

export interface AlertView {
  id: string;
  kind: "security" | "health";
  rule: string;
  title: string;
  severity: AlertSeverity;
  status: "new" | "acknowledged" | "closed";
  subject: string;
  count: number;
  firstAt: string;
  lastAt: string;
  summary: string;
  serviceId: string | null;
  ackBy: string | null;
  ackAt: string | null;
  verdict: Verdict | null;
  notes: { at: string; by: string | null; text: string }[];
  escalationLevel: number;
  href: string | null;
}

function toView(a: AlertRow, notes: (typeof PulseAlertNotes.$inferSelect)[]): AlertView {
  return {
    id: a.id,
    kind: a.kind as AlertView["kind"],
    rule: a.kind === "security" ? (a.ruleKey ?? "Security") : (HEALTH_LABEL[a.alertKind as AlertKind] ?? "Health"),
    title: a.title,
    severity: a.severity as AlertSeverity,
    status: a.status as AlertView["status"],
    subject: a.subject,
    count: a.count,
    firstAt: a.firstAt.toISOString(),
    lastAt: a.lastAt.toISOString(),
    summary: a.summary,
    serviceId: a.serviceId,
    ackBy: a.ackBy,
    ackAt: iso(a.ackAt),
    verdict: a.verdict as Verdict | null,
    notes: notes.map((n) => ({ at: n.at.toISOString(), by: n.by, text: n.text })),
    escalationLevel: a.escalationLevel,
    href: a.href,
  };
}

/** Open alerts plus what closed in the last 30 days. `security` false hides security alerts from this person. */
export async function listAlerts(opts: { security: boolean }): Promise<{ alerts: AlertView[]; people: Record<string, string> }> {
  const since = new Date(Date.now() - 30 * DAY);
  const rows = await dbClient.db
    .select()
    .from(PulseAlerts)
    .where(and(or(ne(PulseAlerts.status, "closed"), gte(PulseAlerts.closedAt, since)), opts.security ? undefined : eq(PulseAlerts.kind, "health")))
    .orderBy(desc(PulseAlerts.lastAt))
    .limit(300);
  const notes = rows.length ? await dbClient.db.select().from(PulseAlertNotes).where(inArray(PulseAlertNotes.alertId, rows.map((r) => r.id))).orderBy(PulseAlertNotes.at) : [];
  const people = await namesOf([...rows.flatMap((r) => [r.ackBy, r.closedBy]), ...notes.map((n) => n.by)]);
  return { alerts: rows.map((r) => toView(r, notes.filter((n) => n.alertId === r.id))), people };
}

export async function loadAlert(id: string, opts: { security: boolean }): Promise<AlertRow> {
  const [a] = await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.id, id));
  if (!a || (a.kind === "security" && !opts.security)) throw new ApiError("Alert not found", 404);
  return a;
}

export async function alertDetail(id: string, opts: { security: boolean }) {
  const a = await loadAlert(id, opts);
  const notes = await dbClient.db.select().from(PulseAlertNotes).where(eq(PulseAlertNotes.alertId, id)).orderBy(PulseAlertNotes.at);
  const actions = await listActionRows(and(eq(PulseActions.alertId, id)));
  const [rule] = a.ruleKey ? await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, a.ruleKey)) : [];
  const people = await namesOf([a.ackBy, a.closedBy, ...notes.map((n) => n.by), ...actions.map((x) => (x.by === "system" ? null : x.by))]);
  return { alert: toView(a, notes), actions, runbook: await findRunbook(a.runbook), rule: rule ? { key: rule.key, title: rule.title, mode: rule.mode } : null, people };
}

/** Acknowledge: stops escalation. Idempotent. */
export async function acknowledgeAlert(id: string, actor: Actor, security: boolean, request?: RequestContext): Promise<void> {
  await loadAlert(id, { security });
  const [row] = await dbClient.db
    .update(PulseAlerts)
    .set({ status: "acknowledged", ackBy: userId(actor), ackAt: new Date() })
    .where(and(eq(PulseAlerts.id, id), eq(PulseAlerts.status, "new")))
    .returning({ id: PulseAlerts.id });
  if (row) await auditPulse(dbClient.db, actor, "alert.acknowledged", { type: "alert", id }, { request });
}

export async function addAlertNote(id: string, actor: Actor, text: string, security: boolean): Promise<void> {
  const a = await loadAlert(id, { security });
  if (a.status === "closed") throw new ApiError("This alert is closed.", 409);
  await dbClient.db.insert(PulseAlertNotes).values({ alertId: id, by: userId(actor), text: text.trim() });
}

export async function closeAlert(id: string, actor: Actor, verdict: Verdict, note: string, security: boolean, request?: RequestContext): Promise<void> {
  const a = await loadAlert(id, { security });
  if (a.status === "closed") return;
  const now = new Date();
  await dbClient.db.transaction(async (tx) => {
    await tx
      .update(PulseAlerts)
      .set({ status: "closed", verdict, closedBy: userId(actor), closedAt: now, ...(a.ackBy ? {} : { ackBy: userId(actor), ackAt: now }) })
      .where(eq(PulseAlerts.id, id));
    if (note.trim()) await tx.insert(PulseAlertNotes).values({ alertId: id, by: userId(actor), text: note.trim() });
    await auditPulse(tx, actor, "alert.closed", { type: "alert", id }, { metadata: { verdict, title: a.title }, reason: note.trim() || undefined, request });
  });
}
