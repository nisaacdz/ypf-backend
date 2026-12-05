/**
 * Money moving between the organisation's own accounts, and checking the
 * books against bank statements.
 *
 *  - Transfers between Paystack, the bank and MoMo (any charge is an expense).
 *  - Bank charges and interest the statement shows.
 *  - Withholding tax paid over to GRA (clears 2400).
 *  - Cash and cheques collected in person (1102) banked into the bank or MoMo.
 *  - Reconciliation: statement lines are matched to journal lines (each line
 *    once), the difference is explained, and someone other than the preparer
 *    signs it off with a fresh step-up.
 */
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { hasFreshStepUp, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type SessionAuthState } from "@/modules/core/public";
import { Accounts, BankReconciliations, Funds, JournalEntries, JournalLines, ReconciledLines } from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { fromUnits, isMoney, normalise, toUnits } from "../domain/money";
import { accountIdByCode } from "./cash";
import { postSystemJournal } from "./journals";
import { getEntityById } from "./setup";

export const PLACES = { PAYSTACK: POSTING_ACCOUNTS.PAYSTACK_CLEARING, BANK: POSTING_ACCOUNTS.BANK, MOMO: POSTING_ACCOUNTS.MOMO } as const;
export type Place = keyof typeof PLACES;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const localToday = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

function positive(amount: string, what: string) {
  if (!isMoney(amount) || toUnits(amount) <= 0n) throw new ApiError(`Enter ${what}`, 422);
  return normalise(amount);
}

async function checkDate(entityId: string, date: string) {
  if (!DATE.test(date)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  const entity = await getEntityById(entityId);
  if (date > localToday(entity.timezone)) throw new ApiError("The date can't be in the future", 422);
}

async function generalFund(db: DbOrTx, entityId: string): Promise<string> {
  const [f] = await db.select({ id: Funds.id }).from(Funds).where(and(eq(Funds.entityId, entityId), eq(Funds.code, "GEN"), eq(Funds.active, true)));
  if (!f) throw new ApiError("The general fund (GEN) is missing or inactive", 409, "FUND_REQUIRED");
  return f.id;
}

/** Posted balance of an account (debit minus credit), optionally up to a date. */
export async function accountBalance(db: DbOrTx, accountId: string, upTo?: string): Promise<string> {
  const [r] = await db
    .select({ v: sql<string>`coalesce(sum(${JournalLines.debit} - ${JournalLines.credit}), 0)::text` })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .where(and(eq(JournalEntries.status, "POSTED"), eq(JournalLines.accountId, accountId), upTo ? lte(JournalEntries.postingDate, upTo) : undefined));
  return normalise(r.v);
}

/** Posts once per source; the same bank reference can't be recorded twice. */
async function postOnce(tx: Parameters<typeof postSystemJournal>[0], input: Parameters<typeof postSystemJournal>[1], actor: Actor) {
  const { entry, created } = await postSystemJournal(tx, input, actor);
  if (!created) throw new ApiError(`That's already recorded (${entry.number}). Check the reference.`, 409, "ALREADY_RECORDED");
  return entry;
}

// ─── Moving money ───────────────────────────────────────────────────────────

export async function transferFunds(
  entityId: string,
  input: { from: Place; to: Place; amount: string; fee?: string | null; date: string; reference: string },
  actor: Actor,
  request?: RequestContext,
) {
  requireUser(actor);
  if (input.from === input.to) throw new ApiError("Choose two different accounts", 422);
  const amount = positive(input.amount, "the amount that left the first account");
  const fee = input.fee && toUnits(normalise(input.fee)) > 0n ? normalise(input.fee) : "0.00";
  if (toUnits(fee) >= toUnits(amount)) throw new ApiError("The charge can't be the whole amount", 422);
  const reference = input.reference.trim();
  if (reference.length < 3) throw new ApiError("Enter the reference from the bank or Paystack", 422);
  await checkDate(entityId, input.date);
  return dbClient.db.transaction(async (tx) => {
    const from = await accountIdByCode(tx, entityId, PLACES[input.from]);
    const to = await accountIdByCode(tx, entityId, PLACES[input.to]);
    const held = await accountBalance(tx, from, input.date);
    if (toUnits(amount) > toUnits(held)) throw new ApiError(`Only ${held} is recorded in that account on ${input.date}`, 422, "INSUFFICIENT_FUNDS");
    const lines = [
      { accountId: to, debit: fromUnits(toUnits(amount) - toUnits(fee)), description: reference },
      ...(toUnits(fee) > 0n ? [{ accountId: await accountIdByCode(tx, entityId, POSTING_ACCOUNTS.BANK_CHARGES), debit: fee, fundId: await generalFund(tx, entityId), description: "Transfer charge" }] : []),
      { accountId: from, credit: amount, description: reference },
    ];
    const entry = await postOnce(tx, { entityId, postingDate: input.date, memo: `Transfer ${input.from} → ${input.to} · ${reference}`, source: { type: "finance.transfer", id: `${entityId}:${input.from}:${reference}` }, lines }, actor);
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash.transferred", resource: { type: "journal_entry", id: entry.id }, metadata: { from: input.from, to: input.to, amount, fee, journal: entry.number }, request });
    return entry;
  });
}

export async function recordBankItem(
  entityId: string,
  input: { place: Place; kind: "CHARGE" | "INTEREST"; amount: string; date: string; description?: string | null },
  actor: Actor,
  request?: RequestContext,
) {
  requireUser(actor);
  const amount = positive(input.amount, "the amount");
  await checkDate(entityId, input.date);
  const desc = input.description?.trim() || (input.kind === "CHARGE" ? "Bank charge" : "Interest");
  return dbClient.db.transaction(async (tx) => {
    const place = await accountIdByCode(tx, entityId, PLACES[input.place]);
    const fundId = await generalFund(tx, entityId);
    const other = await accountIdByCode(tx, entityId, input.kind === "CHARGE" ? POSTING_ACCOUNTS.BANK_CHARGES : POSTING_ACCOUNTS.OTHER_INCOME);
    const lines =
      input.kind === "CHARGE"
        ? [{ accountId: other, debit: amount, fundId, description: desc }, { accountId: place, credit: amount, description: desc }]
        : [{ accountId: place, debit: amount, description: desc }, { accountId: other, credit: amount, fundId, description: desc }];
    const { entry } = await postSystemJournal(
      tx,
      { entityId, postingDate: input.date, memo: `${input.kind === "CHARGE" ? "Bank charge" : "Interest received"}: ${desc}`, source: { type: input.kind === "CHARGE" ? "finance.bank_charge" : "finance.bank_interest", id: crypto.randomUUID() }, lines },
      actor,
    );
    await recordAuditEvent(tx, { actor, module: "finance", action: input.kind === "CHARGE" ? "bank.charge_recorded" : "bank.interest_recorded", resource: { type: "journal_entry", id: entry.id }, metadata: { place: input.place, amount, journal: entry.number }, request });
    return entry;
  });
}

/** Withholding tax deducted from suppliers, paid over to GRA. */
export async function remitWithholdingTax(
  entityId: string,
  input: { amount: string; date: string; from: "BANK" | "MOMO"; reference: string; period: string },
  actor: Actor,
  request?: RequestContext,
) {
  requireUser(actor);
  const amount = positive(input.amount, "the amount paid");
  const reference = input.reference.trim();
  if (reference.length < 3) throw new ApiError("Enter GRA's payment reference or receipt number", 422);
  if (!input.period.trim()) throw new ApiError("Say which period it's for", 422);
  await checkDate(entityId, input.date);
  return dbClient.db.transaction(async (tx) => {
    const wht = await accountIdByCode(tx, entityId, POSTING_ACCOUNTS.WHT_PAYABLE);
    const owed = fromUnits(-toUnits(await accountBalance(tx, wht)));
    if (toUnits(amount) > toUnits(owed)) throw new ApiError(`Only ${owed} is owed to GRA`, 422, "OVER_REMITTANCE");
    const from = await accountIdByCode(tx, entityId, PLACES[input.from]);
    const entry = await postOnce(
      tx,
      {
        entityId,
        postingDate: input.date,
        memo: `WHT paid to GRA for ${input.period.trim()} · ${reference}`,
        source: { type: "finance.wht_remittance", id: `${entityId}:${reference}` },
        lines: [{ accountId: wht, debit: amount, description: `WHT ${input.period.trim()}` }, { accountId: from, credit: amount, description: reference }],
      },
      actor,
    );
    await recordAuditEvent(tx, { actor, module: "finance", action: "tax.remitted", resource: { type: "journal_entry", id: entry.id }, metadata: { amount, period: input.period, journal: entry.number }, request });
    return entry;
  });
}

/** Cash and cheques collected in person, not banked yet: balance and recent collections. */
export async function cashAwaitingDeposit(entityId: string) {
  const id = await accountIdByCode(dbClient.db, entityId, POSTING_ACCOUNTS.CASH_AWAITING_DEPOSIT);
  const items = await dbClient.db
    .select({ date: JournalEntries.postingDate, memo: JournalEntries.memo, amount: JournalLines.debit })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .where(and(eq(JournalEntries.status, "POSTED"), eq(JournalLines.accountId, id), sql`${JournalLines.debit} > 0`))
    .orderBy(desc(JournalEntries.postingDate))
    .limit(20);
  return { balance: await accountBalance(dbClient.db, id), items: items.map((i) => ({ ...i, amount: normalise(i.amount) })) };
}

export async function depositCash(entityId: string, input: { amount: string; date: string; into: "BANK" | "MOMO"; reference: string }, actor: Actor, request?: RequestContext) {
  requireUser(actor);
  const amount = positive(input.amount, "the amount banked");
  const reference = input.reference.trim();
  if (reference.length < 3) throw new ApiError("Enter the deposit slip number", 422);
  await checkDate(entityId, input.date);
  return dbClient.db.transaction(async (tx) => {
    const held = await accountIdByCode(tx, entityId, POSTING_ACCOUNTS.CASH_AWAITING_DEPOSIT);
    const balance = await accountBalance(tx, held, input.date);
    if (toUnits(amount) > toUnits(balance)) throw new ApiError(`Only ${balance} is recorded as collected and not yet banked`, 422, "OVER_DEPOSIT");
    const into = await accountIdByCode(tx, entityId, PLACES[input.into]);
    const entry = await postOnce(
      tx,
      { entityId, postingDate: input.date, memo: `Cash and cheques banked · slip ${reference}`, source: { type: "finance.deposit", id: `${entityId}:${reference}` }, lines: [{ accountId: into, debit: amount, description: reference }, { accountId: held, credit: amount, description: reference }] },
      actor,
    );
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash.deposited", resource: { type: "journal_entry", id: entry.id }, metadata: { into: input.into, amount, journal: entry.number }, request });
    return entry;
  });
}

// ─── Reconciliation ─────────────────────────────────────────────────────────

export type StatementLine = { date: string; description: string; amount: string };
export type BookLine = { key: string; entryId: string; date: string; memo: string; amount: string };

const dayGap = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Suggests which journal lines match which statement lines: same amount,
 * within five days, each used once, closest date first. Lines already
 * reconciled are left out.
 */
export async function matchStatement(entityId: string, place: Place, lines: StatementLine[]) {
  if (lines.length === 0 || lines.length > 2000) throw new ApiError("Upload 1–2,000 statement lines", 400);
  for (const l of lines) if (!DATE.test(l.date) || !/^-?\d+(\.\d{1,2})?$/.test(l.amount)) throw new ApiError("Each line needs a date (YYYY-MM-DD) and an amount", 400);
  const accountId = await accountIdByCode(dbClient.db, entityId, PLACES[place]);
  const dates = lines.map((l) => l.date).sort();
  const rows = await dbClient.db
    .select({ id: JournalLines.id, entryId: JournalEntries.id, date: JournalEntries.postingDate, memo: JournalEntries.memo, debit: JournalLines.debit, credit: JournalLines.credit })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .leftJoin(ReconciledLines, eq(ReconciledLines.journalLineId, JournalLines.id))
    .where(and(eq(JournalEntries.status, "POSTED"), eq(JournalLines.accountId, accountId), gte(JournalEntries.postingDate, addDays(dates[0], -7)), lte(JournalEntries.postingDate, addDays(dates[dates.length - 1], 7)), sql`${ReconciledLines.journalLineId} IS NULL`))
    .orderBy(asc(JournalEntries.postingDate));
  const book: BookLine[] = rows.map((r) => ({ key: r.id, entryId: r.entryId, date: r.date, memo: r.memo, amount: fromUnits(toUnits(normalise(r.debit)) - toUnits(normalise(r.credit))) }));
  const used = new Set<string>();
  const matches = lines.map((sl, i) => {
    const want = toUnits(normalise(sl.amount.replace(/^-/, ""))) * (sl.amount.startsWith("-") ? -1n : 1n);
    const hit = book.filter((b) => !used.has(b.key) && toUnits(b.amount) === want && dayGap(b.date, sl.date) <= 5).sort((x, y) => dayGap(x.date, sl.date) - dayGap(y.date, sl.date))[0] ?? null;
    if (hit) used.add(hit.key);
    return { statementIndex: i, book: hit };
  });
  const last = dates[dates.length - 1];
  return { matches, unmatchedBook: book.filter((b) => !used.has(b.key) && b.date <= last), bookBalance: await accountBalance(dbClient.db, accountId, last) };
}

const signedMoney = (x: string) => (x.startsWith("-") ? fromUnits(-toUnits(normalise(x.slice(1)))) : normalise(x));

export async function saveReconciliation(
  entityId: string,
  input: { place: Place; statementDate: string; statementBalance: string; matchedKeys: string[]; unexplained: StatementLine[]; notOnStatement: number; note?: string | null },
  actor: Actor,
  request?: RequestContext,
) {
  const by = requireUser(actor);
  if (!DATE.test(input.statementDate)) throw new ApiError("statementDate must be YYYY-MM-DD", 400);
  if (!/^-?\d+(\.\d{1,2})?$/.test(input.statementBalance)) throw new ApiError("Enter the closing balance on the statement", 422);
  const keys = [...new Set(input.matchedKeys)];
  return dbClient.db.transaction(async (tx) => {
    const accountId = await accountIdByCode(tx, entityId, PLACES[input.place]);
    if (keys.length) {
      const lines = await tx
        .select({ id: JournalLines.id, accountId: JournalLines.accountId, entityId: JournalEntries.entityId, status: JournalEntries.status, date: JournalEntries.postingDate })
        .from(JournalLines)
        .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
        .where(inArray(JournalLines.id, keys));
      if (lines.length !== keys.length || lines.some((l) => l.accountId !== accountId || l.entityId !== entityId || l.status !== "POSTED" || l.date > input.statementDate)) {
        throw new ApiError("Some matched entries aren't on this account up to the statement date", 422, "INVALID_MATCH");
      }
      const done = await tx.select().from(ReconciledLines).where(inArray(ReconciledLines.journalLineId, keys));
      if (done.length) throw new ApiError("Some entries were already reconciled on another statement", 409, "ALREADY_RECONCILED");
    }
    const statementBalance = signedMoney(input.statementBalance);
    const bookBalance = await accountBalance(tx, accountId, input.statementDate);
    const [row] = await tx
      .insert(BankReconciliations)
      .values({
        entityId,
        accountId,
        statementDate: input.statementDate,
        statementBalance,
        bookBalance,
        difference: fromUnits(toUnits(statementBalance) - toUnits(bookBalance)),
        matchedCount: keys.length,
        unexplained: input.unexplained.map((u) => ({ date: u.date, description: u.description.trim().slice(0, 300), amount: signedMoney(u.amount) })),
        notOnStatement: Math.max(0, Math.floor(input.notOnStatement)),
        note: input.note?.trim() || null,
        preparedBy: by,
      })
      .returning();
    if (keys.length) await tx.insert(ReconciledLines).values(keys.map((journalLineId) => ({ journalLineId, reconciliationId: row.id })));
    await recordAuditEvent(tx, { actor, module: "finance", action: "bank.reconciled", resource: { type: "bank_reconciliation", id: row.id }, metadata: { place: input.place, statementDate: input.statementDate, difference: row.difference, matched: keys.length }, request });
    return row;
  });
}

export async function reviewReconciliation(id: string, entityId: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  const by = requireUser(actor);
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator to sign off the reconciliation", 403, "STEP_UP_REQUIRED");
  return dbClient.db.transaction(async (tx) => {
    const [r] = await tx.select().from(BankReconciliations).where(eq(BankReconciliations.id, id)).for("update");
    if (!r || r.entityId !== entityId) throw new ApiError("Reconciliation not found", 404);
    if (r.status === "REVIEWED") throw new ApiError("Already signed off", 409);
    if (r.preparedBy === by) throw new ApiError("Someone other than the preparer must sign it off", 403, "SOD_SELF_APPROVAL");
    const [row] = await tx.update(BankReconciliations).set({ status: "REVIEWED", reviewedBy: by, reviewedAt: new Date() }).where(eq(BankReconciliations.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "bank.reconciliation_reviewed", resource: { type: "bank_reconciliation", id }, request });
    return row;
  });
}

export async function listReconciliations(entityId: string) {
  const rows = await dbClient.db
    .select({ r: BankReconciliations, code: Accounts.code, name: Accounts.name })
    .from(BankReconciliations)
    .innerJoin(Accounts, eq(BankReconciliations.accountId, Accounts.id))
    .where(eq(BankReconciliations.entityId, entityId))
    .orderBy(desc(BankReconciliations.statementDate), desc(BankReconciliations.preparedAt))
    .limit(200);
  return rows.map(({ r, code, name }) => ({
    ...r,
    accountCode: code,
    accountName: name,
    statementBalance: normalise(r.statementBalance),
    bookBalance: normalise(r.bookBalance),
    difference: normalise(r.difference),
  }));
}
