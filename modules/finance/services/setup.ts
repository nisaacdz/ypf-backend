/**
 * Ledger setup: the legal entity, fiscal years with monthly periods, the
 * starter chart of accounts, default funds and ledger settings. Every
 * function is idempotent (safe to run again; existing rows are kept).
 */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { LegalEntities, recordAuditEvent, type Actor, type DbOrTx } from "@/modules/core/public";
import { Accounts, FiscalPeriods, FiscalYears, Funds, LedgerSettings, TaxCodes } from "../db/schema";
import { DEFAULT_FUNDS, NPO_GHANA_COA, defaultNormalBalance } from "../domain/coaTemplate";

export type EntityRow = typeof LegalEntities.$inferSelect;

export const YPF_GHANA = {
  code: "GH",
  name: "YPF Ghana",
  country: "GH",
  baseCurrency: "GHS",
  timezone: "Africa/Accra",
  fiscalYearStartMonth: 1,
};

export async function ensureEntity(def: typeof YPF_GHANA = YPF_GHANA, db: DbOrTx = dbClient.db): Promise<EntityRow> {
  await db.insert(LegalEntities).values(def).onConflictDoNothing({ target: LegalEntities.code });
  const [row] = await db.select().from(LegalEntities).where(eq(LegalEntities.code, def.code));
  return row;
}

export async function getEntityByCode(code: string, db: DbOrTx = dbClient.db): Promise<EntityRow> {
  const [row] = await db.select().from(LegalEntities).where(eq(LegalEntities.code, code));
  if (!row || !row.active) throw new ApiError(`Unknown entity "${code}"`, 404);
  return row;
}

export async function getEntityById(id: string, db: DbOrTx = dbClient.db): Promise<EntityRow> {
  const [row] = await db.select().from(LegalEntities).where(eq(LegalEntities.id, id));
  if (!row) throw new ApiError("Unknown entity", 404);
  return row;
}

function iso(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function lastDay(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The 12 monthly periods of a fiscal year (pure). Year label = calendar year it ends in. */
export function fiscalYearPeriods(year: number, startMonth: number) {
  const periods: { periodNo: number; startDate: string; endDate: string }[] = [];
  // A Jan–Dec year labelled 2027 runs Jan 2027–Dec 2027; a Jul–Jun year labelled 2027 runs Jul 2026–Jun 2027.
  let y = startMonth === 1 ? year : year - 1;
  let m = startMonth;
  for (let i = 1; i <= 12; i++) {
    periods.push({ periodNo: i, startDate: iso(y, m, 1), endDate: iso(y, m, lastDay(y, m)) });
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return { startDate: periods[0].startDate, endDate: periods[11].endDate, periods };
}

export async function ensureFiscalYear(entity: EntityRow, year: number, db: DbOrTx = dbClient.db) {
  const plan = fiscalYearPeriods(year, entity.fiscalYearStartMonth);
  await db
    .insert(FiscalYears)
    .values({ entityId: entity.id, year, startDate: plan.startDate, endDate: plan.endDate })
    .onConflictDoNothing();
  const [fy] = await db
    .select()
    .from(FiscalYears)
    .where(and(eq(FiscalYears.entityId, entity.id), eq(FiscalYears.year, year)));
  await db
    .insert(FiscalPeriods)
    .values(plan.periods.map((p) => ({ ...p, entityId: entity.id, fiscalYearId: fy.id })))
    .onConflictDoNothing();
  return fy;
}

export async function loadChartTemplate(entity: EntityRow, db: DbOrTx = dbClient.db): Promise<number> {
  let created = 0;
  const idByCode = new Map<string, string>();
  for (const a of await db.select({ id: Accounts.id, code: Accounts.code }).from(Accounts).where(eq(Accounts.entityId, entity.id))) {
    idByCode.set(a.code, a.id);
  }
  for (const t of NPO_GHANA_COA) {
    if (idByCode.has(t.code)) continue;
    const parentId = t.parent ? idByCode.get(t.parent) : undefined;
    if (t.parent && !parentId) throw new Error(`Template parent ${t.parent} missing for ${t.code}`);
    const [row] = await db
      .insert(Accounts)
      .values({
        entityId: entity.id,
        code: t.code,
        name: t.name,
        type: t.type,
        normalBalance: t.normalBalance ?? defaultNormalBalance(t.type),
        parentId: parentId ?? null,
        postable: t.postable ?? true,
        isCash: t.isCash ?? false,
        isControl: t.isControl ?? false,
        restriction: t.restriction ?? null,
        functionalClass: t.functionalClass ?? null,
        requiredDims: t.requiredDims ?? [],
        description: t.description ?? null,
      })
      .returning({ id: Accounts.id });
    idByCode.set(t.code, row.id);
    created++;
  }
  for (const f of DEFAULT_FUNDS) {
    const r = await db.insert(Funds).values({ entityId: entity.id, ...f }).onConflictDoNothing().returning({ id: Funds.id });
    created += r.length;
  }
  if (entity.country === "GH") created += await seedGhanaWithholdingTax(entity, idByCode.get("2400")!, db);
  return created;
}

/**
 * Ghana withholding-tax codes, seeded INACTIVE: the Finance Director must
 * confirm each rate against current GRA guidance before it's applied.
 * Rates here are the commonly published resident rates and are a starting
 * point only.
 */
export const GHANA_WHT_DEFAULTS = [
  { code: "WHT_GOODS", name: "WHT on supply of goods", category: "GOODS", ratePercent: "3" },
  { code: "WHT_WORKS", name: "WHT on supply of works", category: "WORKS", ratePercent: "5" },
  { code: "WHT_SERVICES", name: "WHT on supply of services", category: "SERVICES", ratePercent: "7.5" },
  { code: "WHT_RENT", name: "WHT on rent", category: "RENT", ratePercent: "8" },
];

async function seedGhanaWithholdingTax(entity: EntityRow, whtPayableAccountId: string, db: DbOrTx): Promise<number> {
  const r = await db
    .insert(TaxCodes)
    .values(
      GHANA_WHT_DEFAULTS.map((t) => ({
        entityId: entity.id,
        ...t,
        type: "WHT",
        accountId: whtPayableAccountId,
        effectiveFrom: "2020-01-01",
        active: false,
        note: "Seeded default — confirm the current GRA rate before activating.",
      })),
    )
    .onConflictDoNothing()
    .returning({ id: TaxCodes.id });
  return r.length;
}

/** One-call setup used by the setup script and POST /finance/setup. */
export async function setupLedger(
  options: { years: number[]; actor: Actor; entity?: typeof YPF_GHANA },
): Promise<{ entity: EntityRow; accountsAndFundsCreated: number; years: number[] }> {
  return dbClient.db.transaction(async (tx) => {
    const entity = await ensureEntity(options.entity ?? YPF_GHANA, tx);
    for (const y of options.years) await ensureFiscalYear(entity, y, tx);
    const created = await loadChartTemplate(entity, tx);
    await recordAuditEvent(tx, {
      actor: options.actor,
      module: "finance",
      action: "ledger.setup_run",
      resource: { type: "legal_entity", id: entity.id },
      metadata: { years: options.years, created },
    });
    return { entity, accountsAndFundsCreated: created, years: options.years };
  });
}

// ─── Settings ───────────────────────────────────────────────────────────────

export const SettingKeys = {
  /** Only sub-ledger transactions completed on or after this date (YYYY-MM-DD) are posted. */
  REVENUE_SYNC_START: "revenue_sync_start_date",
} as const;

export async function getSetting<T>(entityId: string, key: string, db: DbOrTx = dbClient.db): Promise<T | null> {
  const [row] = await db
    .select()
    .from(LedgerSettings)
    .where(and(eq(LedgerSettings.entityId, entityId), eq(LedgerSettings.key, key)));
  return (row?.value as T) ?? null;
}

export async function setSetting(entityId: string, key: string, value: unknown, actor: Actor, reason: string): Promise<void> {
  await dbClient.db.transaction(async (tx) => {
    const before = await getSetting(entityId, key, tx);
    await tx
      .insert(LedgerSettings)
      .values({ entityId, key, value: value as object, updatedBy: actor.type === "USER" ? actor.constituentId : null })
      .onConflictDoUpdate({
        target: [LedgerSettings.entityId, LedgerSettings.key],
        set: { value: value as object, updatedBy: actor.type === "USER" ? actor.constituentId : null, updatedAt: new Date() },
      });
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "ledger.setting_changed",
      resource: { type: "ledger_setting", id: `${entityId}:${key}` },
      before: { value: before },
      after: { value },
      reason,
    });
  });
}
