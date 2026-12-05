/**
 * Finance notifications, worked out from the state of things when asked
 * (so they're never out of date and nothing has to remember to send them):
 *
 *  - approvals waiting for you (and reminders the requester sent about them)
 *  - decisions on what you submitted: approved, declined, sent back
 *  - approvals someone handed to you while they're away
 *  - budget moves waiting for the Finance Director
 *  - receipts you recorded that someone voided
 *  - board questions for you to answer, and answers to your questions
 *
 * Each has a stable key; fin.notification_reads remembers which you've read.
 * Reminders: the requester (or the Finance Director) can nudge the approvers
 * of a request still waiting, at most once a day.
 */
import { and, desc, eq, gt, inArray, like, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { latestInstanceFor, listMyTasks, recordAuditEvent, type Actor } from "@/modules/core/public";
import { ApprovalDelegations, WorkflowInstances } from "@/modules/core/db/schema";
import { Constituents } from "@/db/schema/core";
import { ApprovalReminders, BudgetVirements, IncomeReceipts, NotificationReads } from "../db/schema";
import { normalise } from "../domain/money";
import { oversightNotices } from "./oversight";

const DAY = 86_400_000;
const LABEL: Record<string, string> = {
  "finance.spend_request": "Spend request",
  "finance.expense_claim": "Expense claim",
  "finance.cash_advance": "Cash advance",
  "finance.bill": "Supplier invoice",
  "finance.payment_voucher": "Payment",
  "finance.manual_journal": "Journal",
  "finance.budget": "Budget",
};
const PATH: Record<string, (id: string) => string> = {
  "finance.spend_request": (id) => `/spend/${id}`,
  "finance.expense_claim": (id) => `/claims/${id}`,
  "finance.cash_advance": (id) => `/advances/${id}`,
  "finance.bill": (id) => `/bills/${id}`,
  "finance.payment_voucher": (id) => `/payments/vouchers/${id}`,
  "finance.manual_journal": (id) => `/ledger/journals/${id}`,
  "finance.budget": (id) => `/budgets/${id}`,
};

type Note = { id: string; at: string; title: string; body: string | null; href: string | null; tone: "good" | "warn" | "bad" | "info" };

function me(actor: Actor) {
  if (actor.type !== "USER") throw new ApiError("Notifications are for people", 400);
  return actor.constituentId;
}

async function namesOf(ids: string[]) {
  const want = [...new Set(ids)];
  if (!want.length) return new Map<string, string>();
  const rows = await dbClient.db.select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, want));
  return new Map(rows.map((r) => [r.id, `${r.first} ${r.last}`]));
}

const amountOf = (facts: unknown) => {
  const a = (facts as { amount?: { value?: string; currency?: string } } | null)?.amount;
  return a?.value ? `${a.currency ?? "GHS"} ${normalise(a.value)}` : null;
};

async function compute(entityId: string, actor: Actor, opts: { approvesBudgetMoves: boolean }): Promise<Note[]> {
  const uid = me(actor);
  const since = new Date(Date.now() - 30 * DAY);
  const notes: Note[] = [];

  // Waiting for you, and reminders about them.
  const tasks = (await listMyTasks(actor, 200)).filter((t) => t.instance.docType.startsWith("finance."));
  const instanceIds = tasks.map((t) => t.instance.id);
  const reminders = instanceIds.length
    ? await dbClient.db.select().from(ApprovalReminders).where(and(inArray(ApprovalReminders.instanceId, instanceIds), gt(ApprovalReminders.sentAt, new Date(Date.now() - 7 * DAY)), ne(ApprovalReminders.sentBy, uid)))
    : [];
  const mine = await dbClient.db
    .select()
    .from(WorkflowInstances)
    .where(and(eq(WorkflowInstances.submittedBy, uid), like(WorkflowInstances.docType, "finance.%"), inArray(WorkflowInstances.status, ["APPROVED", "REJECTED", "RETURNED"]), gt(WorkflowInstances.completedAt, since)))
    .orderBy(desc(WorkflowInstances.completedAt))
    .limit(100);
  const delegations = await dbClient.db
    .select()
    .from(ApprovalDelegations)
    .where(and(eq(ApprovalDelegations.delegateId, uid), gt(ApprovalDelegations.validUntil, new Date()), gt(ApprovalDelegations.createdAt, since)));
  const voids = await dbClient.db
    .select()
    .from(IncomeReceipts)
    .where(and(eq(IncomeReceipts.entityId, entityId), eq(IncomeReceipts.recordedBy, uid), eq(IncomeReceipts.status, "VOIDED"), gt(IncomeReceipts.voidedAt, since)));
  const moves = opts.approvesBudgetMoves
    ? await dbClient.db.select().from(BudgetVirements).where(and(eq(BudgetVirements.entityId, entityId), eq(BudgetVirements.status, "PENDING"), ne(BudgetVirements.requestedBy, uid)))
    : [];
  const names = await namesOf([...reminders.map((r) => r.sentBy), ...delegations.map((d) => d.delegatorId), ...voids.map((v) => v.voidedBy!), ...moves.map((m) => m.requestedBy)]);

  for (const t of tasks) {
    const label = LABEL[t.instance.docType] ?? "Request";
    notes.push({
      id: `task:${t.instance.id}:${t.step.stepIndex}`,
      at: (t.step.activatedAt ?? t.instance.submittedAt).toISOString(),
      title: `Waiting for you: ${label.toLowerCase()}`,
      body: [t.step.name, amountOf(t.instance.facts), t.onBehalfOf ? "as a delegate" : null].filter(Boolean).join(" · ") || null,
      href: "/approvals",
      tone: "info",
    });
  }
  for (const r of reminders) {
    const t = tasks.find((x) => x.instance.id === r.instanceId)!;
    notes.push({ id: `rem:${r.id}`, at: r.sentAt.toISOString(), title: `Reminder from ${names.get(r.sentBy) ?? "the requester"}: waiting for you`, body: LABEL[t.instance.docType] ?? null, href: "/approvals", tone: "warn" });
  }
  for (const i of mine) {
    const label = LABEL[i.docType] ?? "Request";
    const what = i.status === "APPROVED" ? "approved" : i.status === "REJECTED" ? "declined" : "sent back to you";
    notes.push({
      id: `wf:${i.id}:${i.status}`,
      at: (i.completedAt ?? i.submittedAt).toISOString(),
      title: `Your ${label.toLowerCase()} was ${what}`,
      body: i.outcomeReason ?? amountOf(i.facts),
      href: PATH[i.docType]?.(i.resourceId) ?? null,
      tone: i.status === "APPROVED" ? "good" : i.status === "REJECTED" ? "bad" : "warn",
    });
  }
  for (const d of delegations) {
    notes.push({
      id: `del:${d.id}`,
      at: d.createdAt.toISOString(),
      title: d.revokedAt ? `${names.get(d.delegatorId) ?? "Someone"} took back their approvals` : `${names.get(d.delegatorId) ?? "Someone"} handed you their approvals`,
      body: `${d.validFrom.toISOString().slice(0, 10)} to ${d.validUntil.toISOString().slice(0, 10)} · ${d.reason}`,
      href: "/approvals",
      tone: "info",
    });
  }
  for (const m of moves) {
    notes.push({ id: `vir:${m.id}`, at: m.requestedAt.toISOString(), title: `Budget move to approve: GHS ${normalise(m.amount)}`, body: `${names.get(m.requestedBy) ?? "Someone"}: ${m.reason}`, href: `/budgets/${m.budgetId}`, tone: "info" });
  }
  for (const v of voids) {
    notes.push({ id: `void:${v.id}`, at: v.voidedAt!.toISOString(), title: `Receipt ${v.receiptNo} was voided`, body: `${names.get(v.voidedBy!) ?? "Someone"}: ${v.voidReason ?? ""}`, href: null, tone: "warn" });
  }
  // Board questions waiting for an answer from you, and answers to yours.
  notes.push(...(await oversightNotices(entityId, actor, { isDirector: opts.approvesBudgetMoves })));
  return notes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
}

export async function listNotifications(entityId: string, actor: Actor, opts: { approvesBudgetMoves: boolean }) {
  const uid = me(actor);
  const notes = await compute(entityId, actor, opts);
  const read = notes.length
    ? new Set((await dbClient.db.select({ key: NotificationReads.key }).from(NotificationReads).where(and(eq(NotificationReads.constituentId, uid), inArray(NotificationReads.key, notes.map((n) => n.id))))).map((r) => r.key))
    : new Set<string>();
  return notes.map((n) => ({ ...n, to: uid, read: read.has(n.id) }));
}

/** Marks some (or all current) notifications read. */
export async function markNotificationsRead(entityId: string, actor: Actor, ids: string[] | undefined, opts: { approvesBudgetMoves: boolean }) {
  const uid = me(actor);
  const keys = ids?.length ? ids : (await compute(entityId, actor, opts)).map((n) => n.id);
  if (!keys.length) return;
  await dbClient.db.insert(NotificationReads).values(keys.slice(0, 500).map((key) => ({ constituentId: uid, key }))).onConflictDoNothing();
}

/** Nudge the approvers of a request still waiting. */
export async function remindApprovers(docType: string, resourceId: string, actor: Actor, opts: { isDirector: boolean }) {
  const uid = me(actor);
  if (!docType.startsWith("finance.")) throw new ApiError("Not a Finance request", 400);
  const detail = await latestInstanceFor(docType, resourceId);
  if (!detail || detail.instance.status !== "PENDING") throw new ApiError("This isn't waiting for approval any more", 409);
  if (detail.instance.submittedBy !== uid && !opts.isDirector) throw new ApiError("Only the requester or the Finance Director can send a reminder", 403);
  const [last] = await dbClient.db
    .select()
    .from(ApprovalReminders)
    .where(and(eq(ApprovalReminders.instanceId, detail.instance.id), gt(ApprovalReminders.sentAt, new Date(Date.now() - DAY))));
  if (last) throw new ApiError("A reminder was sent in the last 24 hours", 429, "REMINDED_RECENTLY");
  await dbClient.db.transaction(async (tx) => {
    const [r] = await tx.insert(ApprovalReminders).values({ instanceId: detail.instance.id, sentBy: uid }).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "approval.reminded", resource: { type: docType, id: resourceId }, metadata: { reminderId: r.id, instanceId: detail.instance.id } });
  });
}
