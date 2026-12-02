/**
 * Tax codes: effective-dated rates the Finance Director confirms before use.
 * A rate change is a new code version (new effective date), never an edit.
 */
import { and, asc, desc, eq, gte, isNull, lte, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type DbOrTx, type RequestContext } from "@/modules/core/public";
import { TaxCodes } from "../db/schema";
import { isMoney, normalise } from "../domain/money";

export type TaxCodeRow = typeof TaxCodes.$inferSelect;

export async function listTaxCodes(entityId: string) {
  return dbClient.db.select().from(TaxCodes).where(eq(TaxCodes.entityId, entityId)).orderBy(asc(TaxCodes.code), desc(TaxCodes.effectiveFrom));
}

/** Confirm (activate) a code after checking the rate with current GRA guidance. */
export async function confirmTaxCode(id: string, note: string, actor: Actor, request?: RequestContext): Promise<TaxCodeRow> {
  if (actor.type !== "USER") throw new ApiError("Tax rates are confirmed by people", 400);
  if (!note.trim()) throw new ApiError("Say what you checked the rate against", 400);
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx.update(TaxCodes).set({ active: true, confirmedBy: actor.constituentId, note: note.trim() }).where(eq(TaxCodes.id, id)).returning();
    if (!row) throw new ApiError("Tax code not found", 404);
    await recordAuditEvent(tx, { actor, module: "finance", action: "tax_code.confirmed", resource: { type: "tax_code", id }, metadata: { code: row.code, rate: normalise(row.ratePercent) }, reason: note, request });
    return row;
  });
}

/** A new rate from a date: ends the previous version the day before. */
export async function newTaxRate(
  entityId: string,
  input: { code: string; ratePercent: string; effectiveFrom: string; note: string },
  actor: Actor,
  request?: RequestContext,
): Promise<TaxCodeRow> {
  if (actor.type !== "USER") throw new ApiError("Tax rates are set by people", 400);
  if (!isMoney(input.ratePercent)) throw new ApiError("The rate must be a decimal, e.g. 7.5", 400);
  return dbClient.db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(TaxCodes)
      .where(and(eq(TaxCodes.entityId, entityId), eq(TaxCodes.code, input.code), isNull(TaxCodes.effectiveTo)))
      .orderBy(desc(TaxCodes.effectiveFrom));
    if (!current) throw new ApiError(`Unknown tax code ${input.code}`, 404);
    if (input.effectiveFrom <= current.effectiveFrom) throw new ApiError("The new rate must start after the current one", 400);
    const dayBefore = new Date(Date.parse(`${input.effectiveFrom}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    await tx.update(TaxCodes).set({ effectiveTo: dayBefore }).where(eq(TaxCodes.id, current.id));
    const [row] = await tx
      .insert(TaxCodes)
      .values({ ...current, id: undefined, ratePercent: input.ratePercent, effectiveFrom: input.effectiveFrom, effectiveTo: null, active: true, confirmedBy: actor.constituentId, note: input.note })
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "tax_code.rate_changed", resource: { type: "tax_code", id: row.id }, before: { rate: normalise(current.ratePercent) }, after: { rate: input.ratePercent, from: input.effectiveFrom }, reason: input.note, request });
    return row;
  });
}

/** The active WHT code for a supplier category on a date, if any. */
export async function whtCodeFor(db: DbOrTx, entityId: string, category: string, date: string): Promise<TaxCodeRow | null> {
  const [row] = await db
    .select()
    .from(TaxCodes)
    .where(
      and(
        eq(TaxCodes.entityId, entityId),
        eq(TaxCodes.type, "WHT"),
        eq(TaxCodes.category, category),
        eq(TaxCodes.active, true),
        lte(TaxCodes.effectiveFrom, date),
        or(isNull(TaxCodes.effectiveTo), gte(TaxCodes.effectiveTo, date)),
      ),
    )
    .orderBy(desc(TaxCodes.effectiveFrom));
  return row ?? null;
}
