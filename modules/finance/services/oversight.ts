/**
 * Oversight for the management board and the UMS super admin: what Finance
 * did, read from the tamper-evident audit trail, with the higher-risk things
 * (money out, control changes, role changes, books changed after the fact)
 * flagged to look at one by one.
 *
 *  - The board / super admin mark an item reviewed, or ask Finance about it.
 *  - The Finance Director, or whoever did it, answers.
 *  - Notes are append-only (fin.oversight_notes); an item's status is its
 *    latest note. Asking and answering are themselves audited.
 *
 * Plus a one-screen summary: cash, what's owed, budget used, what's waiting,
 * whether payouts are frozen, the latest reconciliations and whether the
 * audit chain is intact.
 */
import { PATH } from "./paths";
import { and, desc, eq, gt, inArray, like, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, verifyAuditChain, type Actor } from "@/modules/core/public";
import { AuditEvents, RoleRequests, WorkflowInstances } from "@/modules/core/db/schema";
import { Constituents } from "@/db/schema/core";
import { Accounts, BankReconciliations, OversightNotes, Vendors } from "../db/schema";
import { normalise } from "../domain/money";
import { dashboard } from "./statements";
import { payoutsFrozen, PAYOUTS_FROZEN_SETTING } from "./payments";

type Category = "money_out" | "controls" | "books" | "people" | "money_in" | "routine";
type Status = "TO_REVIEW" | "QUERIED" | "ANSWERED" | "REVIEWED" | "INFO";
type Event = typeof AuditEvents.$inferSelect;
type Ctx = { docType: string | null; facts: unknown; name: string | null };

const WINDOW_DAYS = 180;
const DOC_LABEL: Record<string, string> = {
  "finance.spend_request": "Spend request",
  "finance.expense_claim": "Expense claim",
  "finance.cash_advance": "Cash advance",
  "finance.bill": "Supplier invoice",
  "finance.payment_voucher": "Payment",
  "finance.manual_journal": "Journal",
  "finance.budget": "Budget",
};
const SETTING_LABEL: Record<string, string> = {
  org_profile: "organisation details",
  payment_policy: "payment rules",
  vendor_policy: "supplier rules",
  payment_options: "payment options",
  claim_policy: "expense claim rules",
  advance_policy: "cash advance rules",
  app_security: "security",
  app_gtai: "GTAI assistant",
  revenue_sync_start: "revenue sync start",
};

const over = (n: number) => (a: number | null) => (a ?? 0) >= n;

/** Which audit actions the board sees, how they're grouped, and which to look at one by one. */
const RULES: { match: RegExp; category: Category; title: (e: Event, c: Ctx) => string; high?: boolean | ((amount: number | null) => boolean) }[] = [
  { match: /^payment_batch\.released$/, category: "money_out", title: (_e, c) => `Payment run released${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^payment\.reversed$/, category: "money_out", title: (_e, c) => `Payment reversed${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^expense_claim\.paid$/, category: "money_out", title: (_e, c) => `Expense claim paid${c.name ? `: ${c.name}` : ""}`, high: over(2000) },
  { match: /^cash_advance\.disbursed$/, category: "money_out", title: (_e, c) => `Cash advance paid out${c.name ? `: ${c.name}` : ""}`, high: over(2000) },
  { match: /^cash\.transferred$/, category: "money_out", title: () => "Money moved between accounts", high: over(20000) },
  { match: /^tax\.remitted$/, category: "money_out", title: () => "Tax paid to GRA" },
  { match: /^petty_cash\.topped_up$/, category: "money_out", title: () => "Cash box topped up" },
  { match: /^workflow\.approved$/, category: "money_out", title: (_e, c) => `Approved: ${DOC_LABEL[c.docType ?? ""] ?? "request"}`, high: over(20000) },
  { match: /^workflow\.(rejected|returned)$/, category: "routine", title: (e, c) => `${e.action.endsWith("rejected") ? "Declined" : "Sent back"}: ${DOC_LABEL[c.docType ?? ""] ?? "request"}` },

  { match: /^ledger\.setting_changed$/, category: "controls", title: (e, c) => settingTitle(e, c), high: true },
  { match: /^payment_batch\.tamper_detected$/, category: "controls", title: () => "A payment run was changed after it was signed", high: true },
  { match: /^vendor\.payment_details_(approved|rejected)$/, category: "controls", title: (e, c) => `Supplier bank/MoMo details ${e.action.endsWith("approved") ? "approved" : "rejected"}${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^vendor\.(blocked|unblocked)$/, category: "controls", title: (e, c) => `Supplier ${e.action.endsWith("unblocked") ? "unblocked" : "blocked"}${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^vendor\.payment_number_revealed$/, category: "controls", title: (_e, c) => `Supplier's full account number shown${c.name ? `: ${c.name}` : ""}` },
  { match: /^vendor\.(created|verified|updated|payment_details_requested)$/, category: "routine", title: (e, c) => `Supplier ${e.action.split(".")[1].replace("payment_details_requested", "details entered")}${c.name ? `: ${c.name}` : ""}` },
  { match: /^delegation\.(created|revoked)$/, category: "controls", title: (e, c) => (e.action.endsWith("revoked") ? "Approval handover ended" : `Approvals handed to ${c.name ?? "someone"}`), high: true },
  { match: /^approval_policy\.activated$/, category: "controls", title: (_e, c) => `Approval rules changed: ${DOC_LABEL[c.docType ?? ""] ?? "Finance"}`, high: true },
  { match: /^petty_cash\.float_created$/, category: "controls", title: () => "Cash box opened", high: true },
  { match: /^tax_code\.rate_changed$/, category: "controls", title: () => "Tax rate changed", high: true },

  { match: /^role\.(assigned|assigned_with_sod_override|revoked|revoked_all)$/, category: "people", title: (e, c) => `Finance role ${e.action.startsWith("role.assigned") ? "given" : "removed"}${c.name ? `: ${c.name}` : ""}${e.action.endsWith("sod_override") ? " (conflict overridden)" : ""}`, high: true },

  { match: /^account\.(created|updated)$/, category: "books", title: (e, c) => `Chart of accounts ${e.action.endsWith("created") ? "added" : "changed"}${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^journal\.reversed$/, category: "books", title: (_e, c) => `Journal reversed${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^period\.(soft_closed|hard_closed|reopened)$/, category: "books", title: (e) => `Month ${e.action.split(".")[1].replace("_", " ")}`, high: (_a) => true },
  { match: /^income\.voided$/, category: "books", title: (_e, c) => `Receipt voided${c.name ? `: ${c.name}` : ""}`, high: true },
  { match: /^petty_cash\.count_accepted$/, category: "books", title: () => "Cash count difference accepted", high: true },
  { match: /^budget\.move_(approved|rejected)$/, category: "books", title: (e) => `Budget move ${e.action.endsWith("approved") ? "approved" : "declined"}`, high: true },
  { match: /^budget\.approved$/, category: "books", title: () => "Budget approved" },
  { match: /^bank\.(reconciled|reconciliation_reviewed)$/, category: "books", title: (e) => `Bank reconciliation ${e.action.endsWith("reviewed") ? "reviewed" : "prepared"}` },
  { match: /^[a-z_]+\.withdrawn$/, category: "routine", title: (e) => `Withdrawn: ${(e.resourceType ?? "request").replace(/_/g, " ")}` },

  { match: /^income\.[a-z]+_recorded$/, category: "money_in", title: (_e, c) => `Money in recorded${c.name ? `: ${c.name}` : ""}` },
  { match: /^fund\.receipt$/, category: "money_in", title: () => "Grant received" },
  { match: /^cash\.deposited$/, category: "money_in", title: () => "Cash banked" },
];

function settingTitle(e: Event, _c: Ctx) {
  const key = (e.resourceId ?? "").split(":").pop() ?? "";
  if (key === PAYOUTS_FROZEN_SETTING) {
    const v = (e.after as { value?: unknown } | null)?.value;
    return v ? "All payouts frozen" : "Payouts resumed";
  }
  return `Policy changed: ${SETTING_LABEL[key] ?? key.replace(/_/g, " ")}`;
}

const obj = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>) : null);

/** The money involved, from what the event recorded (or the request's facts). */
function amountOf(e: Event, c: Ctx): number | null {
  for (const src of [obj(e.after), obj(e.metadata), obj(c.facts)]) {
    if (!src) continue;
    for (const k of ["amount", "total", "net", "gross"]) {
      const v = src[k];
      const s = typeof v === "string" || typeof v === "number" ? String(v) : (obj(v)?.value as string | undefined);
      if (s && !Number.isNaN(Number(s))) return Number(s);
    }
  }
  return null;
}

/** A short human label for the thing acted on: document number, supplier or person. */
function labelOf(e: Event): string | null {
  for (const src of [obj(e.after), obj(e.metadata)]) {
    if (!src) continue;
    for (const k of ["number", "receiptNo", "legalName", "name", "code"]) if (typeof src[k] === "string" && src[k]) return src[k] as string;
  }
  return null;
}

function isFinanceRole(e: Event) {
  const r = obj(e.after)?.role ?? obj(e.before)?.role ?? obj(e.metadata)?.role;
  return typeof r === "string" && r.startsWith("finance.");
}

async function candidates(entityId: string): Promise<Event[]> {
  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  return dbClient.db
    .select()
    .from(AuditEvents)
    .where(
      and(
        gt(AuditEvents.occurredAt, since),
        or(
          and(eq(AuditEvents.module, "finance"), or(sql`${AuditEvents.resourceType} <> 'ledger_setting'`, like(AuditEvents.resourceId, `${entityId}:%`))),
          inArray(AuditEvents.action, ["workflow.approved", "workflow.rejected", "workflow.returned", "delegation.created", "delegation.revoked", "approval_policy.activated", "role.assigned", "role.assigned_with_sod_override", "role.revoked", "role.revoked_all"]),
        ),
      ),
    )
    .orderBy(desc(AuditEvents.seq))
    .limit(2000);
}

async function names(ids: string[]) {
  const want = [...new Set(ids.filter(Boolean))];
  if (!want.length) return new Map<string, string>();
  const rows = await dbClient.db.select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, want));
  return new Map(rows.map((r) => [r.id, `${r.first} ${r.last}`]));
}

type Note = typeof OversightNotes.$inferSelect;

function statusFrom(notes: Note[], high: boolean): { status: Status; reviewedBy: string | null; reviewedAt: string | null } {
  const last = notes[notes.length - 1];
  const reviewed = [...notes].reverse().find((n) => n.kind === "REVIEWED");
  const status: Status = !last ? (high ? "TO_REVIEW" : "INFO") : last.kind === "QUERY" ? "QUERIED" : last.kind === "ANSWER" ? "ANSWERED" : "REVIEWED";
  return { status, reviewedBy: reviewed?.by ?? null, reviewedAt: reviewed?.at.toISOString() ?? null };
}

export async function oversightItems(entityId: string) {
  const events = await candidates(entityId);

  // Context for the events that need it: the request behind an approval, the supplier, the person.
  const instanceIds = events.filter((e) => e.resourceType === "workflow_instance" && e.resourceId).map((e) => e.resourceId!);
  const instances = instanceIds.length ? await dbClient.db.select({ id: WorkflowInstances.id, docType: WorkflowInstances.docType, facts: WorkflowInstances.facts, resourceId: WorkflowInstances.resourceId }).from(WorkflowInstances).where(inArray(WorkflowInstances.id, [...new Set(instanceIds)])) : [];
  const byInstance = new Map(instances.map((i) => [i.id, i]));
  const vendorIds = events.filter((e) => e.resourceType === "vendor" && e.resourceId).map((e) => e.resourceId!);
  const vendorPmIds = events.map((e) => obj(e.metadata)?.vendorId).filter((x): x is string => typeof x === "string");
  const allVendorIds = [...new Set([...vendorIds, ...vendorPmIds])].filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  const vendors = allVendorIds.length ? new Map((await dbClient.db.select({ id: Vendors.id, name: Vendors.legalName }).from(Vendors).where(inArray(Vendors.id, allVendorIds))).map((v) => [v.id, v.name])) : new Map<string, string>();
  const accountIds = events.filter((e) => e.resourceType === "account" && e.resourceId && /^[0-9a-f-]{36}$/i.test(e.resourceId)).map((e) => e.resourceId!);
  const accounts = accountIds.length ? new Map((await dbClient.db.select({ id: Accounts.id, code: Accounts.code, name: Accounts.name }).from(Accounts).where(inArray(Accounts.id, accountIds))).map((a) => [a.id, `${a.code} ${a.name}`])) : new Map<string, string>();
  const people = await names(
    events.flatMap((e) => {
      const a = obj(e.after);
      return [a?.constituentId, a?.delegateId].filter((x): x is string => typeof x === "string");
    }),
  );

  const picked: { e: Event; rule: (typeof RULES)[number]; ctx: Ctx; href: string | null }[] = [];
  for (const e of events) {
    const rule = RULES.find((r) => r.match.test(e.action));
    if (!rule) continue;
    const inst = e.resourceType === "workflow_instance" ? byInstance.get(e.resourceId ?? "") : undefined;
    if (e.resourceType === "workflow_instance" && !inst?.docType.startsWith("finance.")) continue;
    if (e.action.startsWith("role.") && !isFinanceRole(e)) continue;
    const docType = inst?.docType ?? (typeof obj(e.metadata)?.docType === "string" ? (obj(e.metadata)!.docType as string) : null);
    if (e.action === "approval_policy.activated" && !docType?.startsWith("finance.")) continue;
    const a = obj(e.after);
    const vendorId = e.resourceType === "vendor" ? e.resourceId : (obj(e.metadata)?.vendorId as string | undefined);
    const name =
      (vendorId && vendors.get(vendorId)) ||
      (e.resourceType === "account" && accounts.get(e.resourceId ?? "")) ||
      (typeof a?.constituentId === "string" && people.get(a.constituentId)) ||
      (typeof a?.delegateId === "string" && people.get(a.delegateId)) ||
      labelOf(e);
    picked.push({ e, rule, ctx: { docType, facts: inst?.facts ?? null, name: name || null }, href: linkFor(e, inst, vendorId ?? null) });
  }

  const ids = picked.map((p) => p.e.id);
  const notes = ids.length ? await dbClient.db.select().from(OversightNotes).where(inArray(OversightNotes.auditEventId, ids)).orderBy(OversightNotes.at) : [];
  const byEvent = new Map<string, Note[]>();
  for (const n of notes) byEvent.set(n.auditEventId, [...(byEvent.get(n.auditEventId) ?? []), n]);

  return picked.map(({ e, rule, ctx, href }) => {
    const amount = amountOf(e, ctx);
    const high = typeof rule.high === "function" ? rule.high(amount) : !!rule.high;
    const thread = byEvent.get(e.id) ?? [];
    const decision = obj(e.after);
    return {
      id: e.id,
      at: e.occurredAt.toISOString(),
      actor: e.actorId ?? e.actorLabel ?? "system",
      action: e.action,
      title: rule.title(e, ctx),
      detail: [typeof decision?.step === "string" ? decision.step : null, amount !== null ? `GHS ${normalise(amount.toFixed(2))}` : null, typeof decision?.comment === "string" ? decision.comment : null].filter(Boolean).join(" · ") || null,
      reason: e.reason,
      category: rule.category,
      risk: high ? ("high" as const) : ("normal" as const),
      amount: amount !== null ? normalise(amount.toFixed(2)) : null,
      ...statusFrom(thread, high),
      thread: thread.map((n) => ({ by: n.by, at: n.at.toISOString(), text: n.text, kind: n.kind as "QUERY" | "ANSWER" | "REVIEWED" })),
      hash: e.hash ?? "",
      /** The Finance page for the record this decision was about, to open it read-only. */
      href,
    };
  });
}

const UUID_RE = /^[0-9a-f-]{36}$/i;
const PAGE: Record<string, (id: string) => string> = {
  payment_batch: (id) => `/payments/batches/${id}`,
  payment_voucher: (id) => `/payments/vouchers/${id}`,
  journal_entry: (id) => `/ledger/journals/${id}`,
  expense_claim: (id) => `/claims/${id}`,
  cash_advance: (id) => `/advances/${id}`,
  bill: (id) => `/bills/${id}`,
  spend_request: (id) => `/spend/${id}`,
  budget: (id) => `/budgets/${id}`,
  petty_cash_fund: (id) => `/petty-cash/${id}`,
};
const LIST: Record<string, string> = {
  payment: "/payments",
  budget_virement: "/budgets",
  petty_cash_count: "/petty-cash",
  ledger_setting: "/settings",
  fiscal_period: "/ledger/periods",
  tax_code: "/ledger/tax",
  account: "/ledger/accounts",
  bank_reconciliation: "/bank",
  income_receipt: "/income",
  fund: "/programmes",
  delegation: "/settings",
  approval_policy: "/settings",
};

/** Where in the Finance app a reviewer can see the record behind an event. */
export function linkFor(e: Pick<Event, "resourceType" | "resourceId" | "action">, inst: { docType: string; resourceId: string } | undefined, vendorId: string | null): string | null {
  if (inst) return PATH[inst.docType]?.(inst.resourceId) ?? "/approvals";
  if (vendorId && UUID_RE.test(vendorId)) return `/suppliers?open=${vendorId}`;
  if (e.resourceType === "vendor" || e.resourceType === "vendor_payment_method") return "/suppliers";
  if (e.action.startsWith("role.")) return "/settings?tab=people";
  const id = e.resourceId ?? "";
  const page = e.resourceType ? PAGE[e.resourceType] : undefined;
  if (page && UUID_RE.test(id)) return page(id);
  return (e.resourceType && LIST[e.resourceType]) ?? null;
}

async function itemOrThrow(entityId: string, id: string) {
  const item = (await oversightItems(entityId)).find((i) => i.id === id);
  if (!item) throw new ApiError("Not found", 404);
  return item;
}

function uid(actor: Actor) {
  if (actor.type !== "USER") throw new ApiError("Oversight is done by people", 400);
  return actor.constituentId;
}

/** Board / super admin: mark something as looked at, optionally with a note. */
export async function reviewItem(entityId: string, id: string, note: string, actor: Actor) {
  const by = uid(actor);
  const item = await itemOrThrow(entityId, id);
  if (item.status === "QUERIED") throw new ApiError("There's an open question on this. Wait for Finance's answer first.", 409);
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(OversightNotes).values({ auditEventId: id, kind: "REVIEWED", text: note.trim(), by });
    await recordAuditEvent(tx, { actor, module: "finance", action: "oversight.reviewed", resource: { type: "audit_event", id }, metadata: { title: item.title }, reason: note.trim() || undefined });
  });
}

/** Board / super admin: ask Finance about a decision. */
export async function queryItem(entityId: string, id: string, question: string, actor: Actor) {
  const by = uid(actor);
  if (question.trim().length < 5) throw new ApiError("Write your question", 422);
  const item = await itemOrThrow(entityId, id);
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(OversightNotes).values({ auditEventId: id, kind: "QUERY", text: question.trim(), by });
    await recordAuditEvent(tx, { actor, module: "finance", action: "oversight.queried", resource: { type: "audit_event", id }, metadata: { title: item.title }, reason: question.trim() });
  });
}

/** The Finance Director, or whoever did it, answers an open question. */
export async function answerQuery(entityId: string, id: string, answer: string, actor: Actor, opts: { isDirector: boolean }) {
  const by = uid(actor);
  const item = await itemOrThrow(entityId, id);
  if (item.status !== "QUERIED") throw new ApiError("There's no open question on this", 409);
  if (!opts.isDirector && item.actor !== by) throw new ApiError("The Finance Director, or whoever did it, answers", 403);
  if (answer.trim().length < 5) throw new ApiError("Write your answer", 422);
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(OversightNotes).values({ auditEventId: id, kind: "ANSWER", text: answer.trim(), by });
    await recordAuditEvent(tx, { actor, module: "finance", action: "oversight.answered", resource: { type: "audit_event", id }, metadata: { title: item.title }, reason: answer.trim() });
  });
}

/** Questions waiting for an answer from you (Director, or the person who did it), and answers to questions you asked. */
export async function oversightNotices(entityId: string, actor: Actor, opts: { isDirector: boolean }) {
  const me = uid(actor);
  const since = new Date(Date.now() - 30 * 86_400_000);
  const recent = await dbClient.db.select().from(OversightNotes).where(gt(OversightNotes.at, since));
  if (!recent.length) return [];
  const eventIds = [...new Set(recent.map((n) => n.auditEventId))];
  const all = await dbClient.db.select().from(OversightNotes).where(inArray(OversightNotes.auditEventId, eventIds)).orderBy(OversightNotes.at);
  const items = new Map((await oversightItems(entityId)).filter((i) => eventIds.includes(i.id)).map((i) => [i.id, i]));
  const who = await names(all.map((n) => n.by));
  const out: { id: string; at: string; title: string; body: string | null; href: string | null; tone: "good" | "warn" | "bad" | "info" }[] = [];
  for (const id of eventIds) {
    const item = items.get(id);
    if (!item) continue;
    const thread = all.filter((n) => n.auditEventId === id);
    const last = thread[thread.length - 1];
    if (last.kind === "QUERY" && last.at > since && (opts.isDirector || item.actor === me) && last.by !== me) {
      out.push({ id: `oq:${last.id}`, at: last.at.toISOString(), title: `Question from ${who.get(last.by) ?? "the board"}`, body: `${item.title}: ${last.text}`, href: `/oversight?tab=queries&item=${id}`, tone: "warn" });
    }
    for (const n of thread.filter((x) => x.kind === "ANSWER" && x.at > since)) {
      if (thread.some((q) => q.kind === "QUERY" && q.by === me && q.at < n.at)) {
        out.push({ id: `oa:${n.id}`, at: n.at.toISOString(), title: "Finance answered your question", body: `${item.title}: ${n.text}`, href: `/oversight?item=${id}`, tone: "info" });
      }
    }
  }
  return out;
}

export async function oversightSummary(entityId: string) {
  const [dash, items, frozen, chain] = await Promise.all([dashboard(entityId), oversightItems(entityId), payoutsFrozen(entityId), verifyAuditChain()]);
  const [{ n: waiting }] = await dbClient.db
    .select({ n: sql<number>`count(*)::int` })
    .from(WorkflowInstances)
    .where(and(eq(WorkflowInstances.status, "PENDING"), like(WorkflowInstances.docType, "finance.%")));
  const [{ n: roleRequests }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(RoleRequests).where(and(eq(RoleRequests.status, "PENDING"), eq(RoleRequests.module, "finance")));
  const recs = await dbClient.db
    .select({ r: BankReconciliations, name: Accounts.name })
    .from(BankReconciliations)
    .innerJoin(Accounts, eq(BankReconciliations.accountId, Accounts.id))
    .where(eq(BankReconciliations.entityId, entityId))
    .orderBy(desc(BankReconciliations.statementDate), desc(BankReconciliations.preparedAt));
  const latest = new Map<string, (typeof recs)[number]>();
  for (const x of recs) if (!latest.has(x.r.accountId)) latest.set(x.r.accountId, x);
  const cash = dash.cash.reduce((a, c) => a + Math.round(Number(c.balance) * 100), 0);
  return {
    cash: normalise((cash / 100).toFixed(2)),
    owed: dash.apOutstanding,
    overdue: dash.apOverdue,
    budgetUsedPercent: dash.budgetUsedPercent,
    waitingApproval: waiting,
    toReview: items.filter((i) => i.status === "TO_REVIEW" || i.status === "ANSWERED").length,
    openQueries: items.filter((i) => i.status === "QUERIED").length,
    payoutsFrozen: !!frozen,
    roleRequests,
    lastReconciliation: [...latest.values()].map(({ r, name }) => ({ account: name, date: r.statementDate, agrees: Number(r.difference) === 0, reviewed: r.status === "REVIEWED" })),
    auditChainIntact: chain.ok,
  };
}
