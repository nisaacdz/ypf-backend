/**
 * Chart of accounts and funds maintenance. Structural fields of an account
 * (type, normal balance) can't change once it has postings.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type DbOrTx, type RequestContext } from "@/modules/core/public";
import { Accounts, Funds, JournalLines } from "../db/schema";
import { DIMENSIONS } from "../domain/journal";
import { defaultNormalBalance } from "../domain/coaTemplate";

export type AccountRow = typeof Accounts.$inferSelect;
export type FundRow = typeof Funds.$inferSelect;

export async function listAccounts(entityId: string) {
  return dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entityId)).orderBy(asc(Accounts.code));
}

export async function listFunds(entityId: string) {
  return dbClient.db.select().from(Funds).where(eq(Funds.entityId, entityId)).orderBy(asc(Funds.code));
}

function checkDims(dims: string[] | undefined) {
  for (const d of dims ?? []) {
    if (!(DIMENSIONS as readonly string[]).includes(d)) throw new ApiError(`Unknown dimension "${d}"`, 400);
  }
}

export interface AccountInput {
  code: string;
  name: string;
  type: AccountRow["type"];
  parentCode?: string | null;
  postable?: boolean;
  isCash?: boolean;
  isControl?: boolean;
  restriction?: string | null;
  functionalClass?: string | null;
  requiredDims?: string[];
  description?: string | null;
}

export async function createAccount(entityId: string, input: AccountInput, actor: Actor, request?: RequestContext): Promise<AccountRow> {
  checkDims(input.requiredDims);
  return dbClient.db.transaction(async (tx) => {
    let parentId: string | null = null;
    if (input.parentCode) {
      const [parent] = await tx.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), eq(Accounts.code, input.parentCode)));
      if (!parent) throw new ApiError(`Parent account ${input.parentCode} not found`, 400);
      if (parent.type !== input.type) throw new ApiError("An account must have the same type as its parent", 400);
      parentId = parent.id;
    }
    const [row] = await tx
      .insert(Accounts)
      .values({
        entityId,
        code: input.code,
        name: input.name,
        type: input.type,
        normalBalance: defaultNormalBalance(input.type as never),
        parentId,
        postable: input.postable ?? true,
        isCash: input.isCash ?? false,
        isControl: input.isControl ?? false,
        restriction: input.restriction ?? null,
        functionalClass: input.functionalClass ?? null,
        requiredDims: input.requiredDims ?? [],
        description: input.description ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError(`Account code ${input.code} is already used`, 409);
    await recordAuditEvent(tx, { actor, module: "finance", action: "account.created", resource: { type: "account", id: row.id }, after: row, request });
    return row;
  });
}

export async function updateAccount(
  entityId: string,
  accountId: string,
  patch: { name?: string; description?: string | null; active?: boolean; requiredDims?: string[]; functionalClass?: string | null },
  actor: Actor,
  request?: RequestContext,
): Promise<AccountRow> {
  checkDims(patch.requiredDims);
  return dbClient.db.transaction(async (tx) => {
    const [before] = await tx.select().from(Accounts).where(and(eq(Accounts.id, accountId), eq(Accounts.entityId, entityId))).for("update");
    if (!before) throw new ApiError("Account not found", 404);
    const [row] = await tx
      .update(Accounts)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(Accounts.id, accountId))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "account.updated", resource: { type: "account", id: accountId }, before, after: row, request });
    return row;
  });
}

export async function accountHasPostings(accountId: string): Promise<boolean> {
  const [{ n }] = await dbClient.db
    .select({ n: sql<number>`count(*)::int` })
    .from(JournalLines)
    .where(eq(JournalLines.accountId, accountId));
  return n > 0;
}

export async function createFund(
  entityId: string,
  input: { code: string; name: string; restriction: string; purpose?: string; startDate?: string; endDate?: string },
  actor: Actor,
  request?: RequestContext,
): Promise<FundRow> {
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(Funds)
      .values({ entityId, ...input })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError(`Fund code ${input.code} is already used`, 409);
    await recordAuditEvent(tx, { actor, module: "finance", action: "fund.created", resource: { type: "fund", id: row.id }, after: row, request });
    return row;
  });
}

/**
 * Lines on accounts that must carry a fund (income, spending, net assets) but
 * name none go to the entity's General fund (GEN): money not given for a
 * purpose is unrestricted. Restricted funds are only ever used when chosen.
 */
export async function withDefaultFund<L extends { accountId: string; fundId?: string | null }>(
  db: DbOrTx,
  entityId: string,
  lines: L[],
): Promise<L[]> {
  if (lines.every((l) => l.fundId)) return lines;
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const accounts = await db.select({ id: Accounts.id, requiredDims: Accounts.requiredDims }).from(Accounts).where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, ids)));
  const needsFund = new Set(accounts.filter((a) => (a.requiredDims ?? []).includes("fund")).map((a) => a.id));
  if (!lines.some((l) => !l.fundId && needsFund.has(l.accountId))) return lines;
  const [gen] = await db.select({ id: Funds.id }).from(Funds).where(and(eq(Funds.entityId, entityId), eq(Funds.code, "GEN"), eq(Funds.active, true)));
  if (!gen) throw new ApiError("Choose a fund for each line (there's no active General fund)", 422, "FUND_REQUIRED");
  return lines.map((l) => (!l.fundId && needsFund.has(l.accountId) ? { ...l, fundId: gen.id } : l));
}
