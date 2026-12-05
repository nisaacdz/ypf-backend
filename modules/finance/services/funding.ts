/**
 * Donor funds, money arriving for them, moves between budget lines, and
 * day-one balances.
 *
 *  - Funds: General (GEN) is unrestricted; donor funds are restricted and
 *    name the donor, the programme they pay for and what was promised.
 *  - Grant received: Dr bank/MoMo, Cr restricted donations (4110) tagged with
 *    the fund and its programme. Step-up; a bank reference posts once.
 *  - Budget moves (virements): someone with budget rights asks to move money
 *    that is still free on one line of the approved budget to another. The
 *    Finance Director, not the asker, decides with step-up; on approval both
 *    lines change in one transaction (the database lets an approved budget's
 *    lines change only for an approved move).
 *  - Opening balances: one OPENING journal (the only manual entry allowed on
 *    control accounts), the difference going to net assets, approved like
 *    any manual journal. Once per entity.
 */
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { Projects } from "@/db/schema/activities";
import { hasFreshStepUp, recordAuditEvent, type Actor, type RequestContext, type SessionAuthState } from "@/modules/core/public";
import { Accounts, BudgetLines, Budgets, BudgetVirements, FiscalYears, Funds, JournalEntries, JournalLines } from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { splitOf } from "../domain/budget";
import { fromUnits, isMoney, normalise, toUnits } from "../domain/money";
import { actualSpend, committedSpend, lockBudget } from "./availability";
import { PLACES } from "./bank";
import { accountIdByCode } from "./cash";
import { createDraft, postSystemJournal, submitDraft } from "./journals";
import { getEntityById } from "./setup";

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

// ─── Funds ──────────────────────────────────────────────────────────────────

export type FundInput = {
  code: string;
  name: string;
  /** UNRESTRICTED, or a donor restriction (TEMP_PURPOSE, TEMP_TIME, PERMANENT). */
  restriction: "UNRESTRICTED" | "TEMP_PURPOSE" | "TEMP_TIME" | "PERMANENT";
  donor?: string | null;
  purpose?: string | null;
  projectId?: string | null;
  pledged?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  active?: boolean;
};

async function fundHasPostings(fundId: string) {
  const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(JournalLines).where(eq(JournalLines.fundId, fundId));
  return n > 0;
}

/** Adds a fund (id omitted) or changes one. */
export async function saveFund(entityId: string, id: string | null, input: FundInput, actor: Actor, request?: RequestContext) {
  requireUser(actor);
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,20}$/.test(code)) throw new ApiError("Use a short code like UNICEF-26 (letters, digits, dashes)", 422);
  const name = input.name.trim();
  if (name.length < 3) throw new ApiError("Give the fund a name", 422);
  const restricted = input.restriction !== "UNRESTRICTED";
  const donor = input.donor?.trim() || null;
  if (restricted && !donor && code !== "PROJ") throw new ApiError("Say which donor the money is from", 422);
  const pledged = input.pledged?.trim() ? positive(input.pledged.trim(), "the amount promised") : null;
  if (input.endDate && !DATE.test(input.endDate)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  if (input.projectId) {
    const [p] = await dbClient.db.select({ id: Projects.id }).from(Projects).where(eq(Projects.id, input.projectId));
    if (!p) throw new ApiError("Programme not found", 404);
  }
  const values = {
    code,
    name,
    restriction: input.restriction,
    donor,
    purpose: input.purpose?.trim() || null,
    projectId: input.projectId ?? null,
    pledged,
    startDate: input.startDate || null,
    endDate: input.endDate || null,
  };

  return dbClient.db.transaction(async (tx) => {
    const [clash] = await tx.select({ id: Funds.id }).from(Funds).where(and(eq(Funds.entityId, entityId), eq(Funds.code, code), id ? ne(Funds.id, id) : undefined));
    if (clash) throw new ApiError(`Code ${code} is already used`, 409);
    if (!id) {
      const [row] = await tx.insert(Funds).values({ entityId, ...values, active: input.active ?? true }).returning();
      await recordAuditEvent(tx, { actor, module: "finance", action: "fund.created", resource: { type: "fund", id: row.id }, after: row, request });
      return row;
    }
    const [before] = await tx.select().from(Funds).where(eq(Funds.id, id)).for("update");
    if (!before || before.entityId !== entityId) throw new ApiError("Fund not found", 404);
    if (before.code === "GEN" && (code !== "GEN" || restricted || input.active === false)) throw new ApiError("The General fund stays unrestricted and switched on", 409);
    if ((before.restriction !== "UNRESTRICTED") !== restricted && (await fundHasPostings(id))) {
      throw new ApiError("Money has already been recorded against this fund, so whether it's restricted can't change", 409, "FUND_IN_USE");
    }
    const [row] = await tx.update(Funds).set({ ...values, ...(input.active !== undefined ? { active: input.active } : {}) }).where(eq(Funds.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "fund.updated", resource: { type: "fund", id }, before, after: row, request });
    return row;
  });
}

/** Donor money arriving for a fund (a grant tranche). */
export async function recordGrantReceipt(
  entityId: string,
  fundId: string,
  input: { amount: string; date: string; into: "BANK" | "MOMO"; reference: string },
  actor: Actor,
  auth: SessionAuthState,
) {
  requireUser(actor);
  const amount = positive(input.amount, "the amount received");
  if (!DATE.test(input.date)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  const entity = await getEntityById(entityId);
  if (input.date > localToday(entity.timezone)) throw new ApiError("The date can't be in the future", 422);
  const reference = input.reference.trim();
  if (reference.length < 3) throw new ApiError("Enter the bank reference", 422);
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator to record money received", 403, "STEP_UP_REQUIRED");
  const [fund] = await dbClient.db.select().from(Funds).where(eq(Funds.id, fundId));
  if (!fund || fund.entityId !== entityId) throw new ApiError("Fund not found", 404);
  if (!fund.active) throw new ApiError("This fund is switched off", 409);
  const restricted = fund.restriction !== "UNRESTRICTED";
  return dbClient.db.transaction(async (tx) => {
    const into = await accountIdByCode(tx, entityId, PLACES[input.into]);
    const income = await accountIdByCode(tx, entityId, restricted ? POSTING_ACCOUNTS.DONATIONS_RESTRICTED : POSTING_ACCOUNTS.DONATIONS_UNRESTRICTED);
    const { entry, created } = await postSystemJournal(
      tx,
      {
        entityId,
        postingDate: input.date,
        memo: `Grant received: ${fund.donor ?? fund.name} (${fund.code}) · ${reference}`.slice(0, 500),
        source: { type: "finance.grant_receipt", id: `${entityId}:${fund.id}:${reference}` },
        lines: [
          { accountId: into, debit: amount, description: reference },
          { accountId: income, credit: amount, fundId: fund.id, projectId: fund.projectId ?? undefined, description: fund.donor ?? fund.name },
        ],
      },
      actor,
    );
    if (!created) throw new ApiError(`That's already recorded (${entry.number}). Check the reference.`, 409, "ALREADY_RECORDED");
    await recordAuditEvent(tx, { actor, module: "finance", action: "fund.receipt", resource: { type: "fund", id: fund.id }, metadata: { amount, reference, journalEntryId: entry.id } });
    return entry;
  });
}

// ─── Budget moves ───────────────────────────────────────────────────────────

type VirementRow = typeof BudgetVirements.$inferSelect;

async function lineLabels(lineIds: string[]) {
  if (!lineIds.length) return new Map<string, string>();
  const rows = await dbClient.db
    .select({ id: BudgetLines.id, account: Accounts.name, project: Projects.title })
    .from(BudgetLines)
    .innerJoin(Accounts, eq(BudgetLines.accountId, Accounts.id))
    .leftJoin(Projects, eq(BudgetLines.projectId, Projects.id))
    .where(inArray(BudgetLines.id, lineIds));
  return new Map(rows.map((r) => [r.id, `${r.account} · ${r.project ?? "General"}`]));
}

async function showVirements(rows: VirementRow[]) {
  const labels = await lineLabels([...new Set(rows.flatMap((v) => [v.fromLineId, v.toLineId]))]);
  return rows.map((v) => ({
    id: v.id,
    budgetId: v.budgetId,
    fromLineId: v.fromLineId,
    toLineId: v.toLineId,
    fromLabel: labels.get(v.fromLineId) ?? "Budget line",
    toLabel: labels.get(v.toLineId) ?? "Budget line",
    amount: normalise(v.amount),
    reason: v.reason,
    requestedBy: v.requestedBy,
    requestedAt: v.requestedAt.toISOString(),
    status: v.status as "PENDING" | "APPROVED" | "REJECTED",
    decidedBy: v.decidedBy,
    decidedAt: v.decidedAt?.toISOString() ?? null,
    comment: v.comment,
  }));
}

export async function listVirements(entityId: string, budgetId?: string) {
  const rows = await dbClient.db
    .select()
    .from(BudgetVirements)
    .where(and(eq(BudgetVirements.entityId, entityId), budgetId ? eq(BudgetVirements.budgetId, budgetId) : undefined))
    .orderBy(desc(BudgetVirements.requestedAt));
  return showVirements(rows);
}

/** What's still free on a line of the approved budget: budget − spent − committed in its year. */
async function freeOnLine(tx: Parameters<typeof lockBudget>[0], fy: typeof FiscalYears.$inferSelect, line: typeof BudgetLines.$inferSelect) {
  const split = splitOf(line);
  const [actual, committed] = await Promise.all([actualSpend(tx, fy, line.accountId, line, split), committedSpend(tx, fy, line.accountId, line, split)]);
  return fromUnits(toUnits(normalise(line.amount)) - toUnits(actual) - toUnits(committed));
}

async function liveBudget(tx: Parameters<typeof lockBudget>[0], entityId: string, budgetId: string) {
  const [b] = await tx.select().from(Budgets).where(eq(Budgets.id, budgetId)).for("update");
  if (!b || b.entityId !== entityId) throw new ApiError("Budget not found", 404);
  if (b.status !== "APPROVED") throw new ApiError("Money can only be moved within the live (approved) budget", 409, "BUDGET_NOT_LIVE");
  const [fy] = await tx.select().from(FiscalYears).where(eq(FiscalYears.id, b.fiscalYearId));
  await lockBudget(tx, entityId, fy.id);
  return { budget: b, fy };
}

export async function requestVirement(
  entityId: string,
  input: { budgetId: string; fromLineId: string; toLineId: string; amount: string; reason: string },
  actor: Actor,
  request?: RequestContext,
) {
  const by = requireUser(actor);
  const amount = positive(input.amount, "the amount to move");
  const reason = input.reason.trim();
  if (reason.length < 5) throw new ApiError("Say why the money is needed elsewhere", 422);
  if (input.fromLineId === input.toLineId) throw new ApiError("Choose two different lines", 422);
  const row = await dbClient.db.transaction(async (tx) => {
    const { budget, fy } = await liveBudget(tx, entityId, input.budgetId);
    const lines = await tx.select().from(BudgetLines).where(and(eq(BudgetLines.budgetId, budget.id), inArray(BudgetLines.id, [input.fromLineId, input.toLineId])));
    const from = lines.find((l) => l.id === input.fromLineId);
    if (!from || !lines.some((l) => l.id === input.toLineId)) throw new ApiError("Choose two lines of this budget", 422);
    const free = await freeOnLine(tx, fy, from);
    if (toUnits(amount) > toUnits(free)) throw new ApiError(`Only ${free} is still free on that line`, 422, "NOT_ENOUGH_FREE");
    const [v] = await tx.insert(BudgetVirements).values({ entityId, budgetId: budget.id, fromLineId: from.id, toLineId: input.toLineId, amount, reason, requestedBy: by }).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "budget.move_requested", resource: { type: "budget_virement", id: v.id }, after: v, reason, request });
    return v;
  });
  return (await showVirements([row]))[0];
}

/** Spreads a change over the months still to come (all twelve if the year hasn't started). */
function rephase(phasing: string[], delta: bigint, monthIndex: number): string[] {
  const units = phasing.map((m) => toUnits(normalise(m)));
  const first = Math.min(Math.max(monthIndex, 0), 11);
  const left = BigInt(12 - first);
  const each = delta / left;
  for (let i = first; i < 12; i++) units[i] += each;
  units[11] += delta - each * left;
  return units.map(fromUnits);
}

export async function decideVirement(
  entityId: string,
  id: string,
  decision: "APPROVE" | "REJECT",
  comment: string,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
) {
  const by = requireUser(actor);
  const note = comment.trim();
  if (decision === "REJECT" && note.length < 3) throw new ApiError("Say why", 422);
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator to decide a budget move", 403, "STEP_UP_REQUIRED");
  const row = await dbClient.db.transaction(async (tx) => {
    const [v] = await tx.select().from(BudgetVirements).where(eq(BudgetVirements.id, id)).for("update");
    if (!v || v.entityId !== entityId) throw new ApiError("Budget move not found", 404);
    if (v.status !== "PENDING") throw new ApiError("This isn't waiting for a decision", 409);
    if (v.requestedBy === by) throw new ApiError("Someone other than the requester must decide", 403, "SOD_SELF_APPROVAL");
    if (decision === "REJECT") {
      const [r] = await tx.update(BudgetVirements).set({ status: "REJECTED", decidedBy: by, decidedAt: new Date(), comment: note }).where(eq(BudgetVirements.id, id)).returning();
      await recordAuditEvent(tx, { actor, module: "finance", action: "budget.move_rejected", resource: { type: "budget_virement", id }, reason: note, request });
      return r;
    }
    const { fy } = await liveBudget(tx, entityId, v.budgetId).catch((e) => {
      if (e instanceof ApiError && e.code === "BUDGET_NOT_LIVE") throw new ApiError("The budget has changed since this was asked", 409, "BUDGET_CHANGED");
      throw e;
    });
    const lines = await tx.select().from(BudgetLines).where(inArray(BudgetLines.id, [v.fromLineId, v.toLineId])).for("update");
    const from = lines.find((l) => l.id === v.fromLineId);
    const to = lines.find((l) => l.id === v.toLineId);
    if (!from || !to) throw new ApiError("The budget has changed since this was asked", 409, "BUDGET_CHANGED");
    const free = await freeOnLine(tx, fy, from);
    if (toUnits(normalise(v.amount)) > toUnits(free)) throw new ApiError(`Only ${free} is free on that line now`, 422, "NOT_ENOUGH_FREE");

    const [r] = await tx.update(BudgetVirements).set({ status: "APPROVED", decidedBy: by, decidedAt: new Date(), comment: note || null }).where(eq(BudgetVirements.id, id)).returning();
    // The trigger on budget lines allows exactly this change while the setting names an approved move.
    await tx.execute(sql`select set_config('fin.virement_id', ${id}, true)`);
    const amt = toUnits(normalise(v.amount));
    const now = new Date();
    const monthIndex = now.toISOString().slice(0, 4) === fy.startDate.slice(0, 4) ? now.getUTCMonth() : now.toISOString() < fy.startDate ? 0 : 11;
    for (const [line, delta] of [[from, -amt], [to, amt]] as const) {
      await tx
        .update(BudgetLines)
        .set({ amount: fromUnits(toUnits(normalise(line.amount)) + delta), phasing: line.phasing?.length === 12 ? rephase(line.phasing, delta, monthIndex) : line.phasing })
        .where(eq(BudgetLines.id, line.id));
    }
    await tx.execute(sql`select set_config('fin.virement_id', '', true)`);
    await recordAuditEvent(tx, { actor, module: "finance", action: "budget.move_approved", resource: { type: "budget_virement", id }, metadata: { amount: normalise(v.amount), from: from.id, to: to.id }, reason: note || undefined, request });
    return r;
  });
  return (await showVirements([row]))[0];
}

// ─── Opening balances ───────────────────────────────────────────────────────

/**
 * Day-one balances as one OPENING journal sent for approval. Asset and
 * liability amounts are entered on their normal side; the difference is
 * net assets, split into donor-restricted (3200, on the PROJ fund unless
 * another is named) and general (3100, GEN).
 */
export async function createOpeningBalances(
  entityId: string,
  input: { date: string; lines: { accountId: string; amount: string }[]; restricted?: string | null; restrictedFundId?: string | null },
  actor: Actor,
  request?: RequestContext,
) {
  requireUser(actor);
  if (!DATE.test(input.date)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  const [existing] = await dbClient.db
    .select({ id: JournalEntries.id })
    .from(JournalEntries)
    .where(and(eq(JournalEntries.entityId, entityId), eq(JournalEntries.journalType, "OPENING"), ne(JournalEntries.status, "CANCELLED")));
  if (existing) throw new ApiError("Opening balances are already entered. Correct them with a journal.", 409, "OPENING_EXISTS");

  for (const l of input.lines) if (l.amount && !isMoney(l.amount)) throw new ApiError("Amounts are numbers like 1250.00", 422);
  const wanted = input.lines.filter((l) => l.amount && toUnits(l.amount) !== 0n);
  if (!wanted.length) throw new ApiError("Enter at least one balance", 422);
  const accounts = await dbClient.db.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, wanted.map((l) => l.accountId))));
  const byId = new Map(accounts.map((a) => [a.id, a]));

  const lines: { accountId: string; debit?: string; credit?: string; fundId?: string; description?: string }[] = [];
  let net = 0n;
  for (const l of wanted) {
    const a = byId.get(l.accountId);
    if (!a) throw new ApiError("Unknown account", 422);
    if (a.type !== "ASSET" && a.type !== "LIABILITY") throw new ApiError(`${a.code} ${a.name}: opening balances are for what YPF had and owed`, 422);
    const amt = normalise(l.amount);
    if (toUnits(amt) < 0n) throw new ApiError("Enter amounts without a minus sign", 422);
    const debitSide = a.normalBalance === "DEBIT";
    lines.push({ accountId: a.id, ...(debitSide ? { debit: amt } : { credit: amt }), description: "Opening balance" });
    net += debitSide ? toUnits(amt) : -toUnits(amt);
  }
  const restricted = input.restricted?.trim() ? toUnits(positive(input.restricted.trim(), "the restricted reserves")) : 0n;
  if (restricted > net) throw new ApiError("Restricted reserves can't be more than total reserves", 422);
  const general = net - restricted;

  const fundByCode = async (code: string) => (await dbClient.db.select({ id: Funds.id }).from(Funds).where(and(eq(Funds.entityId, entityId), eq(Funds.code, code))))[0]?.id;
  const push = async (code: string, units: bigint, fundId: string | undefined, description: string) => {
    if (units === 0n) return;
    if (!fundId) throw new ApiError("Choose which fund the reserves belong to", 422, "FUND_REQUIRED");
    const accountId = await accountIdByCode(dbClient.db, entityId, code);
    lines.push({ accountId, ...(units > 0n ? { credit: fromUnits(units) } : { debit: fromUnits(-units) }), fundId, description });
  };
  await push("3200", restricted, input.restrictedFundId ?? (await fundByCode("PROJ")), "Opening reserves: donor-restricted");
  await push("3100", general, await fundByCode("GEN"), "Opening reserves: general");

  const draft = await createDraft({ entityId, postingDate: input.date, memo: `Opening balances at ${input.date}`, lines, journalType: "OPENING" }, actor, request);
  return submitDraft(draft.id, actor, request);
}
