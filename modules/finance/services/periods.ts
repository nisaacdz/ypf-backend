/**
 * Accounting periods: OPEN → SOFT_CLOSED (only the Finance Director can post)
 * → HARD_CLOSED (final; the database refuses any change afterwards).
 * A soft close can be reopened; a hard close can't.
 */
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { FiscalPeriods, FiscalYears, JournalEntries } from "../db/schema";

export type PeriodRow = typeof FiscalPeriods.$inferSelect;

export async function listPeriods(entityId: string, year?: number) {
  const rows = await dbClient.db
    .select({ period: FiscalPeriods, year: FiscalYears.year })
    .from(FiscalPeriods)
    .innerJoin(FiscalYears, eq(FiscalPeriods.fiscalYearId, FiscalYears.id))
    .where(and(eq(FiscalPeriods.entityId, entityId), year ? eq(FiscalYears.year, year) : undefined))
    .orderBy(asc(FiscalPeriods.startDate));
  return rows.map((r) => ({ ...r.period, fiscalYear: r.year }));
}

export async function closePeriod(
  periodId: string,
  level: "SOFT" | "HARD",
  actor: Actor,
  request?: RequestContext,
): Promise<PeriodRow> {
  if (actor.type !== "USER") throw new ApiError("Periods are closed by people", 400);
  return dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(FiscalPeriods).where(eq(FiscalPeriods.id, periodId)).for("update");
    if (!p) throw new ApiError("Period not found", 404);
    if (p.status === "HARD_CLOSED") throw new ApiError("This period is already closed for good", 409, "PERIOD_CLOSED");
    const target = level === "HARD" ? "HARD_CLOSED" : "SOFT_CLOSED";
    if (p.status === target) throw new ApiError(`This period is already ${target.toLowerCase().replace("_", "-")}`, 409);

    if (level === "HARD") {
      // Nothing may be left half-done inside a period that closes for good.
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(JournalEntries)
        .where(
          and(
            eq(JournalEntries.entityId, p.entityId),
            inArray(JournalEntries.status, ["DRAFT", "PENDING_APPROVAL"]),
            gte(JournalEntries.postingDate, p.startDate),
            lte(JournalEntries.postingDate, p.endDate),
          ),
        );
      if (n > 0) {
        throw new ApiError(`${n} draft or pending journal(s) are dated in this period. Post, move or cancel them first.`, 409, "OPEN_ITEMS");
      }
      // Earlier periods must be closed for good first, so the books close in order.
      const [{ earlier }] = await tx
        .select({ earlier: sql<number>`count(*)::int` })
        .from(FiscalPeriods)
        .where(and(eq(FiscalPeriods.entityId, p.entityId), lte(FiscalPeriods.endDate, p.startDate), sql`${FiscalPeriods.status} <> 'HARD_CLOSED'`));
      if (earlier > 0) throw new ApiError("Close earlier periods for good before this one.", 409, "EARLIER_PERIODS_OPEN");
    }

    const [row] = await tx
      .update(FiscalPeriods)
      .set({ status: target, closedBy: actor.constituentId, closedAt: new Date() })
      .where(eq(FiscalPeriods.id, periodId))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: level === "HARD" ? "period.hard_closed" : "period.soft_closed",
      resource: { type: "fiscal_period", id: periodId },
      before: { status: p.status },
      after: { status: target, startDate: p.startDate, endDate: p.endDate },
      request,
    });
    return row;
  });
}

export async function reopenPeriod(periodId: string, reason: string, actor: Actor, request?: RequestContext): Promise<PeriodRow> {
  if (!reason.trim()) throw new ApiError("A reason is required to reopen a period", 400);
  return dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(FiscalPeriods).where(eq(FiscalPeriods.id, periodId)).for("update");
    if (!p) throw new ApiError("Period not found", 404);
    if (p.status === "HARD_CLOSED") throw new ApiError("A period closed for good can't be reopened; post corrections in an open period", 409, "PERIOD_CLOSED");
    if (p.status === "OPEN") throw new ApiError("This period is already open", 409);
    const [row] = await tx
      .update(FiscalPeriods)
      .set({ status: "OPEN", closedBy: null, closedAt: null })
      .where(eq(FiscalPeriods.id, periodId))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "period.reopened",
      resource: { type: "fiscal_period", id: periodId },
      reason,
      request,
    });
    return row;
  });
}
