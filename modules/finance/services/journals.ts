/**
 * Journal lifecycle.
 *
 *   MANUAL:   draft → submit (approval workflow) → approved → POSTED
 *                                              ↘ returned/invalidated → DRAFT
 *                                              ↘ rejected → CANCELLED
 *   SYSTEM:   sub-ledger postings (revenue sync) → POSTED directly, idempotent per source
 *   REVERSAL: a POSTED entry with every line swapped; the original is marked reversed
 *
 * Numbers (JE-GH-2027-000001) are assigned gap-free at posting. The database
 * enforces balance, open periods and immutability (migration 0033). This
 * service adds clear errors, permissions, audit and events on top.
 */
import { createHash } from "crypto";
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import {
  decide,
  evaluate,
  loadSubject,
  nextDocumentNumber,
  publishEvent,
  recordAuditEvent,
  submitForApproval,
  type Actor,
  type ApprovalDecision,
  type RequestContext,
  type SessionAuthState,
  type Tx,
} from "@/modules/core/public";
import { Accounts, FiscalPeriods, FiscalYears, JournalEntries, JournalLines } from "../db/schema";
import { reverseLines, validateJournalLines, type AccountForValidation, type JournalLineInput } from "../domain/journal";
import { normalise, sum } from "../domain/money";
import { FinancePermissions, FinanceWorkflows } from "../policies";
import { getEntityById } from "./setup";

export type EntryRow = typeof JournalEntries.$inferSelect;
export type LineRow = typeof JournalLines.$inferSelect;

// ─── Helpers ────────────────────────────────────────────────────────────────

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

async function loadAccounts(db: Tx | typeof dbClient.db, entityId: string, ids: string[]): Promise<Map<string, AccountForValidation>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select()
    .from(Accounts)
    .where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, [...new Set(ids)])));
  return new Map(rows.map((a) => [a.id, a]));
}

function lineValues(entryId: string, lines: JournalLineInput[]) {
  return lines.map((l, i) => ({
    entryId,
    lineNo: i + 1,
    accountId: l.accountId,
    debit: l.debit ?? "0",
    credit: l.credit ?? "0",
    description: l.description ?? null,
    fundId: l.fundId ?? null,
    projectId: l.projectId ?? null,
    eventId: l.eventId ?? null,
    chapterId: l.chapterId ?? null,
    committeeId: l.committeeId ?? null,
    departmentId: l.departmentId ?? null,
    grantId: l.grantId ?? null,
    dims: l.dims ?? null,
  }));
}

/** Stable fingerprint of an entry's content, frozen into the approval request. */
export function contentHash(entry: Pick<EntryRow, "postingDate" | "memo" | "entityId">, lines: LineRow[]): string {
  const canonical = lines
    .slice()
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => [l.accountId, normalise(l.debit), normalise(l.credit), l.fundId, l.projectId, l.eventId, l.chapterId, l.committeeId, l.departmentId, l.grantId, l.description ?? ""]);
  return createHash("sha256").update(JSON.stringify([entry.entityId, entry.postingDate, entry.memo, canonical])).digest("hex");
}

function sumLines(lines: LineRow[], side: "debit" | "credit"): string {
  return lines.length ? sum(lines.map((l) => normalise(l[side]))) : "0.00";
}

const DB_ERRORS: [RegExp, number, string][] = [
  [/UNBALANCED_ENTRY: (.*)/, 422, "UNBALANCED_ENTRY"],
  [/NO_FISCAL_PERIOD: (.*)/, 422, "NO_FISCAL_PERIOD"],
  [/PERIOD_CLOSED: (.*)/, 409, "PERIOD_CLOSED"],
  [/INVALID_ACCOUNT: (.*)/, 422, "INVALID_ACCOUNT"],
  [/POSTED_ENTRY_IMMUTABLE: (.*)/, 409, "POSTED_ENTRY_IMMUTABLE"],
];

/** Turns ledger-guard exceptions from Postgres into clear API errors. */
export function mapLedgerError(err: unknown): unknown {
  const msg = (err as { cause?: { message?: string }; message?: string })?.cause?.message ?? (err as Error)?.message ?? "";
  for (const [re, status, code] of DB_ERRORS) {
    const m = msg.match(re);
    if (m) return new ApiError(m[1], status, code);
  }
  return err;
}

async function periodFor(db: Tx | typeof dbClient.db, entityId: string, date: string) {
  const [p] = await db
    .select({ id: FiscalPeriods.id, status: FiscalPeriods.status, year: FiscalYears.year })
    .from(FiscalPeriods)
    .innerJoin(FiscalYears, eq(FiscalPeriods.fiscalYearId, FiscalYears.id))
    .where(and(eq(FiscalPeriods.entityId, entityId), lte(FiscalPeriods.startDate, date), gte(FiscalPeriods.endDate, date)));
  return p ?? null;
}

// ─── Posting (shared by manual, system and reversal entries) ────────────────

async function postEntry(
  tx: Tx,
  entry: EntryRow,
  actor: Actor,
  options: { allowSoftClosed: boolean; request?: RequestContext },
): Promise<EntryRow> {
  const entity = await getEntityById(entry.entityId, tx);
  const period = await periodFor(tx, entry.entityId, entry.postingDate);
  if (!period) throw new ApiError(`No fiscal period covers ${entry.postingDate}. Set up that fiscal year first.`, 422, "NO_FISCAL_PERIOD");
  if (period.status === "HARD_CLOSED") throw new ApiError(`The period covering ${entry.postingDate} is closed.`, 409, "PERIOD_CLOSED");
  if (period.status === "SOFT_CLOSED" && !options.allowSoftClosed) {
    throw new ApiError(`The period covering ${entry.postingDate} is soft-closed; only the Finance Director can post into it.`, 409, "PERIOD_SOFT_CLOSED");
  }

  const { number } = await nextDocumentNumber(tx, { docType: "JE", scope: entity.code, period: String(period.year) });
  let posted: EntryRow;
  try {
    [posted] = await tx
      .update(JournalEntries)
      .set({
        status: "POSTED",
        number,
        postedAt: new Date(),
        postedBy: actor.type === "USER" ? actor.constituentId : null,
      })
      .where(eq(JournalEntries.id, entry.id))
      .returning();
  } catch (err) {
    throw mapLedgerError(err);
  }

  await recordAuditEvent(tx, {
    actor,
    module: "finance",
    action: "journal.posted",
    resource: { type: "journal_entry", id: posted.id },
    after: { number, type: posted.journalType, date: posted.postingDate, memo: posted.memo, source: posted.sourceType ? `${posted.sourceType}/${posted.sourceId}` : null },
    request: options.request,
  });
  await publishEvent(tx, {
    type: "finance.journal.posted",
    aggregate: { type: "journal_entry", id: posted.id },
    payload: { id: posted.id, number, entityId: posted.entityId, journalType: posted.journalType, postingDate: posted.postingDate },
    actor,
  });
  return posted;
}

// ─── Manual journals ────────────────────────────────────────────────────────

export interface DraftInput {
  entityId: string;
  postingDate: string;
  memo: string;
  lines: JournalLineInput[];
  /** OPENING: day-one balances, which may include control accounts (only once per entity). */
  journalType?: "MANUAL" | "OPENING";
}

async function validateDraft(db: Tx | typeof dbClient.db, input: DraftInput) {
  if (!DATE.test(input.postingDate)) throw new ApiError("postingDate must be YYYY-MM-DD", 400);
  if (!input.memo.trim()) throw new ApiError("A memo is required", 400);
  const accounts = await loadAccounts(db, input.entityId, input.lines.map((l) => l.accountId));
  const result = validateJournalLines(input.lines, accounts, { allowControlAccounts: input.journalType === "OPENING" });
  if (result.problems.length > 0) {
    const first = result.problems[0];
    const err = new ApiError(`${first.line ? `Line ${first.line}: ` : ""}${first.message}`, 422, "INVALID_JOURNAL");
    (err as ApiError & { problems?: unknown }).problems = result.problems;
    throw err;
  }
  return result;
}

export async function createDraft(input: DraftInput, actor: Actor, request?: RequestContext): Promise<EntryRow> {
  const by = requireUser(actor);
  const entity = await getEntityById(input.entityId);
  return dbClient.db.transaction(async (tx) => {
    await validateDraft(tx, input);
    const [entry] = await tx
      .insert(JournalEntries)
      .values({
        entityId: input.entityId,
        journalType: input.journalType ?? "MANUAL",
        postingDate: input.postingDate,
        memo: input.memo.trim(),
        currency: entity.baseCurrency,
        status: "DRAFT",
        createdBy: by,
      })
      .returning();
    await tx.insert(JournalLines).values(lineValues(entry.id, input.lines));
    await recordAuditEvent(tx, { actor, module: "finance", action: "journal.drafted", resource: { type: "journal_entry", id: entry.id }, after: input, request });
    return entry;
  });
}

async function lockEntry(tx: Tx, id: string): Promise<EntryRow> {
  const [entry] = await tx.select().from(JournalEntries).where(eq(JournalEntries.id, id)).for("update");
  if (!entry) throw new ApiError("Journal not found", 404);
  return entry;
}

export async function updateDraft(id: string, input: Omit<DraftInput, "entityId">, actor: Actor, request?: RequestContext): Promise<EntryRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const entry = await lockEntry(tx, id);
    if (entry.status !== "DRAFT") throw new ApiError("Only drafts can be edited", 409, "NOT_DRAFT");
    if (entry.createdBy !== by) throw new ApiError("Only the person who drafted this journal can edit it", 403);
    await validateDraft(tx, { ...input, entityId: entry.entityId, journalType: entry.journalType === "OPENING" ? "OPENING" : "MANUAL" });
    await tx.delete(JournalLines).where(eq(JournalLines.entryId, id));
    await tx.insert(JournalLines).values(lineValues(id, input.lines));
    const [updated] = await tx
      .update(JournalEntries)
      .set({ postingDate: input.postingDate, memo: input.memo.trim() })
      .where(eq(JournalEntries.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "journal.draft_updated", resource: { type: "journal_entry", id }, after: input, request });
    return updated;
  });
}

export async function cancelDraft(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<EntryRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const entry = await lockEntry(tx, id);
    if (entry.status !== "DRAFT") throw new ApiError("Only drafts can be cancelled", 409, "NOT_DRAFT");
    if (entry.createdBy !== by) throw new ApiError("Only the person who drafted this journal can cancel it", 403);
    const [row] = await tx.update(JournalEntries).set({ status: "CANCELLED" }).where(eq(JournalEntries.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "journal.cancelled", resource: { type: "journal_entry", id }, reason, request });
    return row;
  });
}

function journalFacts(entry: EntryRow, lines: LineRow[], currency: string) {
  return {
    amount: { value: sumLines(lines, "debit"), currency },
    scope: { type: "entity" as const, id: entry.entityId },
    createdBy: entry.createdBy ?? undefined,
    contentHash: contentHash(entry, lines),
  };
}

export async function submitDraft(id: string, actor: Actor, request?: RequestContext): Promise<EntryRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const entry = await lockEntry(tx, id);
    if (entry.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    if (entry.createdBy !== by) throw new ApiError("Only the person who drafted this journal can submit it", 403);
    const lines = await tx.select().from(JournalLines).where(eq(JournalLines.entryId, id)).orderBy(asc(JournalLines.lineNo));
    await validateDraft(tx, {
      entityId: entry.entityId,
      postingDate: entry.postingDate,
      memo: entry.memo,
      lines: lines.map((l) => ({ ...l, debit: normalise(l.debit), credit: normalise(l.credit), description: l.description ?? undefined })),
      journalType: entry.journalType === "OPENING" ? "OPENING" : "MANUAL",
    });
    const period = await periodFor(tx, entry.entityId, entry.postingDate);
    if (!period) throw new ApiError(`No fiscal period covers ${entry.postingDate}.`, 422, "NO_FISCAL_PERIOD");
    if (period.status === "HARD_CLOSED") throw new ApiError(`The period covering ${entry.postingDate} is closed.`, 409, "PERIOD_CLOSED");

    const { instance } = await submitForApproval(
      {
        docType: FinanceWorkflows.MANUAL_JOURNAL,
        resource: { id },
        facts: journalFacts(entry, lines, entry.currency),
        actor,
        request,
      },
      tx,
    );
    const [pending] = await tx
      .update(JournalEntries)
      .set({ status: "PENDING_APPROVAL", workflowInstanceId: instance.id })
      .where(eq(JournalEntries.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "journal.submitted", resource: { type: "journal_entry", id }, metadata: { workflowInstanceId: instance.id }, request });
    if (instance.status === "APPROVED") return postEntry(tx, pending, actor, { allowSoftClosed: false, request });
    return pending;
  });
}

export async function decideJournal(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ entry: EntryRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const entry = await lockEntry(tx, id);
    if (entry.status !== "PENDING_APPROVAL" || !entry.workflowInstanceId) {
      throw new ApiError("This journal isn't waiting for approval", 409, "NOT_PENDING");
    }
    const lines = await tx.select().from(JournalLines).where(eq(JournalLines.entryId, id)).orderBy(asc(JournalLines.lineNo));

    // Posting into a soft-closed period needs an extra permission from the approver.
    let allowSoftClosed = false;
    const period = await periodFor(tx, entry.entityId, entry.postingDate);
    if (decision === "APPROVE" && period?.status === "SOFT_CLOSED" && actor.type === "USER") {
      const subject = await loadSubject(actor.constituentId, actor.legacyRoles, tx);
      allowSoftClosed = evaluate(subject, FinancePermissions.PERIOD_POST_SOFT_CLOSED, {
        scope: { type: "entity", id: entry.entityId },
        auth,
      }).allowed;
      if (!allowSoftClosed) {
        throw new ApiError(`The period covering ${entry.postingDate} is soft-closed; only the Finance Director can approve postings into it.`, 409, "PERIOD_SOFT_CLOSED");
      }
    }

    const outcome = await decide(
      {
        instanceId: entry.workflowInstanceId,
        decision,
        comment,
        currentFacts: journalFacts(entry, lines, entry.currency),
        actor,
        auth,
        request,
      },
      tx,
    );

    let updated = entry;
    if (outcome.status === "APPROVED") {
      updated = await postEntry(tx, entry, actor, { allowSoftClosed, request });
    } else if (outcome.status === "REJECTED") {
      [updated] = await tx.update(JournalEntries).set({ status: "CANCELLED" }).where(eq(JournalEntries.id, id)).returning();
    } else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [updated] = await tx.update(JournalEntries).set({ status: "DRAFT", workflowInstanceId: null }).where(eq(JournalEntries.id, id)).returning();
    }
    return { entry: updated, outcome: outcome.status };
  });
}

// ─── System postings (sub-ledgers) ──────────────────────────────────────────

export interface SystemJournalInput {
  entityId: string;
  postingDate: string;
  memo: string;
  source: { type: string; id: string };
  lines: JournalLineInput[];
}

/**
 * Posts a sub-ledger journal straight away. Idempotent per source: if the
 * source was already posted, the existing entry is returned unchanged.
 */
export async function postSystemJournal(tx: Tx, input: SystemJournalInput, actor: Actor): Promise<{ entry: EntryRow; created: boolean }> {
  const [existing] = await tx
    .select()
    .from(JournalEntries)
    .where(
      and(
        eq(JournalEntries.sourceType, input.source.type),
        eq(JournalEntries.sourceId, input.source.id),
        eq(JournalEntries.journalType, "SYSTEM"),
        sql`${JournalEntries.status} <> 'CANCELLED'`,
      ),
    );
  if (existing) return { entry: existing, created: false };

  const entity = await getEntityById(input.entityId, tx);
  const accounts = await loadAccounts(tx, input.entityId, input.lines.map((l) => l.accountId));
  const v = validateJournalLines(input.lines, accounts, { allowControlAccounts: true });
  if (v.problems.length > 0) {
    throw new ApiError(`Can't post ${input.source.type}/${input.source.id}: ${v.problems.map((p) => p.message).join(" ")}`, 422, "INVALID_JOURNAL");
  }
  const [entry] = await tx
    .insert(JournalEntries)
    .values({
      entityId: input.entityId,
      journalType: "SYSTEM",
      postingDate: input.postingDate,
      memo: input.memo,
      currency: entity.baseCurrency,
      status: "DRAFT",
      sourceType: input.source.type,
      sourceId: input.source.id,
    })
    .returning();
  await tx.insert(JournalLines).values(lineValues(entry.id, input.lines));
  const posted = await postEntry(tx, entry, actor, { allowSoftClosed: false });
  return { entry: posted, created: true };
}

// ─── Reversal ───────────────────────────────────────────────────────────────

export async function reverseJournal(
  id: string,
  input: { postingDate: string; reason: string },
  actor: Actor,
  options: { tx?: Tx; request?: RequestContext; allowSoftClosed?: boolean } = {},
): Promise<{ original: EntryRow; reversal: EntryRow }> {
  if (!DATE.test(input.postingDate)) throw new ApiError("postingDate must be YYYY-MM-DD", 400);
  if (!input.reason.trim()) throw new ApiError("A reason is required to reverse a journal", 400);

  const run = async (tx: Tx) => {
    const original = await lockEntry(tx, id);
    if (original.status !== "POSTED") throw new ApiError("Only posted journals can be reversed", 409, "NOT_POSTED");
    if (original.reversedById) throw new ApiError(`${original.number} was already reversed`, 409, "ALREADY_REVERSED");
    if (original.journalType === "REVERSAL") throw new ApiError("A reversing entry can't itself be reversed; post a new journal instead", 409);
    if (input.postingDate < original.postingDate) throw new ApiError("A reversal can't be dated before the original entry", 400);

    const lines = await tx.select().from(JournalLines).where(eq(JournalLines.entryId, id)).orderBy(asc(JournalLines.lineNo));
    const [draft] = await tx
      .insert(JournalEntries)
      .values({
        entityId: original.entityId,
        journalType: "REVERSAL",
        postingDate: input.postingDate,
        memo: `Reversal of ${original.number}: ${input.reason.trim()}`,
        currency: original.currency,
        status: "DRAFT",
        reversalOfId: original.id,
        sourceType: original.sourceType,
        sourceId: original.sourceId,
        createdBy: actor.type === "USER" ? actor.constituentId : null,
      })
      .returning();
    const swapped = reverseLines(lines.map((l) => ({ ...l, debit: normalise(l.debit), credit: normalise(l.credit) })));
    await tx.insert(JournalLines).values(
      swapped.map((l, i) => ({
        entryId: draft.id,
        lineNo: i + 1,
        accountId: l.accountId,
        debit: l.debit,
        credit: l.credit,
        description: l.description,
        fundId: l.fundId,
        projectId: l.projectId,
        eventId: l.eventId,
        chapterId: l.chapterId,
        committeeId: l.committeeId,
        departmentId: l.departmentId,
        grantId: l.grantId,
        dims: l.dims,
      })),
    );
    const reversal = await postEntry(tx, draft, actor, { allowSoftClosed: options.allowSoftClosed ?? false, request: options.request });
    const [marked] = await tx
      .update(JournalEntries)
      .set({ reversedById: reversal.id, reversedAt: new Date() })
      .where(eq(JournalEntries.id, original.id))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "journal.reversed",
      resource: { type: "journal_entry", id: original.id },
      reason: input.reason,
      metadata: { reversal: reversal.number },
      request: options.request,
    });
    return { original: marked, reversal };
  };
  return options.tx ? run(options.tx) : dbClient.db.transaction(run);
}

// ─── Reading ────────────────────────────────────────────────────────────────

export async function getJournal(id: string) {
  const [entry] = await dbClient.db.select().from(JournalEntries).where(eq(JournalEntries.id, id));
  if (!entry) return null;
  const lines = await dbClient.db
    .select({
      line: JournalLines,
      accountCode: Accounts.code,
      accountName: Accounts.name,
    })
    .from(JournalLines)
    .innerJoin(Accounts, eq(JournalLines.accountId, Accounts.id))
    .where(eq(JournalLines.entryId, id))
    .orderBy(asc(JournalLines.lineNo));
  return {
    ...entry,
    totalDebit: sumLines(lines.map((l) => l.line), "debit"),
    totalCredit: sumLines(lines.map((l) => l.line), "credit"),
    lines: lines.map((l) => ({
      ...l.line,
      debit: normalise(l.line.debit),
      credit: normalise(l.line.credit),
      accountCode: l.accountCode,
      accountName: l.accountName,
    })),
  };
}

export async function listJournals(filters: {
  entityId: string;
  status?: string;
  journalType?: string;
  from?: string;
  to?: string;
  limit?: number;
  /** Also return each entry's lines (with account code and name). */
  includeLines?: boolean;
}) {
  const conditions: SQL[] = [eq(JournalEntries.entityId, filters.entityId)];
  if (filters.status) conditions.push(eq(JournalEntries.status, filters.status));
  if (filters.journalType) conditions.push(eq(JournalEntries.journalType, filters.journalType));
  if (filters.from) conditions.push(gte(JournalEntries.postingDate, filters.from));
  if (filters.to) conditions.push(lte(JournalEntries.postingDate, filters.to));
  const entries = await dbClient.db
    .select()
    .from(JournalEntries)
    .where(and(...conditions))
    .orderBy(desc(JournalEntries.postingDate), desc(JournalEntries.createdAt))
    .limit(Math.min(filters.limit ?? 100, 500));
  if (entries.length === 0) return [];

  // Totals for every entry (and lines when asked) in one query, not one per entry.
  const rows = await dbClient.db
    .select({ line: JournalLines, accountCode: Accounts.code, accountName: Accounts.name })
    .from(JournalLines)
    .innerJoin(Accounts, eq(JournalLines.accountId, Accounts.id))
    .where(inArray(JournalLines.entryId, entries.map((e) => e.id)))
    .orderBy(asc(JournalLines.entryId), asc(JournalLines.lineNo));
  const byEntry = new Map<string, typeof rows>();
  for (const r of rows) byEntry.set(r.line.entryId, [...(byEntry.get(r.line.entryId) ?? []), r]);

  return entries.map((entry) => {
    const lines = byEntry.get(entry.id) ?? [];
    return {
      ...entry,
      totalDebit: sumLines(lines.map((l) => l.line), "debit"),
      totalCredit: sumLines(lines.map((l) => l.line), "credit"),
      ...(filters.includeLines
        ? {
            lines: lines.map((l) => ({
              ...l.line,
              debit: normalise(l.line.debit),
              credit: normalise(l.line.credit),
              accountCode: l.accountCode,
              accountName: l.accountName,
            })),
          }
        : {}),
    };
  });
}

