/**
 * The organisation's Finance settings as the app shows them, and Finance's
 * audit trail.
 *
 * Most sections are the policies the backend already enforces, stored as
 * ledger settings: claims (claim_policy), advances (advance_policy), payment
 * release and cooling-off (payment_policy, vendor_policy). The organisation's
 * details come from the legal entity plus a receipt profile. Approval limits
 * live in the approval policies (core workflows), so they're shown here but
 * changed there. Security and GTAI preferences are the app's own.
 *
 * Changes: Finance Director, step-up, a reason; each changed setting is
 * audited with before and after.
 */
import { and, count, desc, eq, gte, ilike, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { hasFreshApproval, verifyAuditChain, type Actor, type SessionAuthState } from "@/modules/core/public";
import { AuditEvents } from "@/modules/core/db/schema";
import { Constituents } from "@/db/schema/core";
import { DEFAULT_CLAIM_POLICY, type ClaimPolicySettings } from "../domain/claimPolicy";
import { isMoney, normalise } from "../domain/money";
import { ADVANCE_POLICY_SETTING, DEFAULT_ADVANCE_POLICY, type AdvancePolicy } from "./advances";
import { CLAIM_POLICY_SETTING } from "./claims";
import { DEFAULT_PAYMENT_POLICY, PAYMENT_POLICY_SETTING } from "./payments";
import { getEntityById, getSetting, setSetting } from "./setup";
import { DEFAULT_VENDOR_POLICY, VENDOR_POLICY_SETTING } from "./vendors";

const PROFILE = "org_profile";
const APPROVAL_LIMITS = "approval_limits";
const PAYMENT_OPTIONS = "payment_options";
const SECURITY = "app_security";
const GTAI = "app_gtai";

const DEFAULTS = {
  profile: { legalName: "", tin: "", address: "", email: "", receiptStyle: "classic" as "classic" | "brand" | "slip" },
  approvals: { budgetHolderLimit: "2000.00", directorLimit: "20000.00", executiveLimit: "100000.00", paymentExecutiveAbove: "100000.00" },
  paymentOptions: { paystackEnabled: true, manualTransfersEnabled: true, dailyDigest: true },
  security: { pinLengths: "4_or_6" as "4_or_6" | "6_only", pinLockAttempts: 5, pinLockMinutes: 15, idleTimeoutMinutes: 30 },
  gtai: { enabled: true, staffAccess: true, showFigures: true },
  claims: { financeReviewAbove: "2000.00" },
};

type Section = "organisation" | "approvals" | "payments" | "claims" | "advances" | "security" | "gtai";
const money = (v: unknown) => normalise(String(v ?? "0"));

async function read<T extends object>(entityId: string, key: string, fallback: T): Promise<T> {
  return { ...fallback, ...((await getSetting<Partial<T>>(entityId, key)) ?? {}) };
}

export async function getOrgSettings(entityId: string) {
  const entity = await getEntityById(entityId);
  const [profile, approvals, payOpts, payment, vendor, claim, advance, security, gtai] = await Promise.all([
    read(entityId, PROFILE, DEFAULTS.profile),
    read(entityId, APPROVAL_LIMITS, DEFAULTS.approvals),
    read(entityId, PAYMENT_OPTIONS, DEFAULTS.paymentOptions),
    read(entityId, PAYMENT_POLICY_SETTING, DEFAULT_PAYMENT_POLICY),
    read(entityId, VENDOR_POLICY_SETTING, DEFAULT_VENDOR_POLICY),
    read<ClaimPolicySettings & { financeReviewAbove?: string }>(entityId, CLAIM_POLICY_SETTING, { ...DEFAULT_CLAIM_POLICY, ...DEFAULTS.claims }),
    read<AdvancePolicy>(entityId, ADVANCE_POLICY_SETTING, DEFAULT_ADVANCE_POLICY),
    read(entityId, SECURITY, DEFAULTS.security),
    read(entityId, GTAI, DEFAULTS.gtai),
  ]);
  return {
    organisation: {
      name: entity.name,
      legalName: profile.legalName || entity.name,
      entityCode: entity.code,
      baseCurrency: entity.baseCurrency,
      timezone: entity.timezone,
      fiscalYearStartMonth: entity.fiscalYearStartMonth,
      tin: profile.tin,
      address: profile.address,
      email: profile.email,
      receiptStyle: profile.receiptStyle,
    },
    approvals: { budgetHolderLimit: money(approvals.budgetHolderLimit), directorLimit: money(approvals.directorLimit), executiveLimit: money(approvals.executiveLimit), paymentExecutiveAbove: money(approvals.paymentExecutiveAbove) },
    payments: {
      dualReleaseAbove: money(payment.dualReleaseAbove),
      coolingOffHours: vendor.coolingOffHours,
      paystackEnabled: payOpts.paystackEnabled,
      manualTransfersEnabled: payOpts.manualTransfersEnabled,
      dailyDigest: payOpts.dailyDigest,
    },
    claims: { receiptRequiredAbove: money(claim.receiptRequiredAbove), maxAgeDays: claim.maxReceiptAgeDays, financeReviewAbove: money(claim.financeReviewAbove ?? DEFAULTS.claims.financeReviewAbove) },
    advances: { defaultDays: advance.defaultDueDays, maxDays: advance.maxDueDays, graceDays: advance.graceDays },
    security,
    gtai,
  };
}

const int = (v: unknown, min: number, max: number, what: string) => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new ApiError(`${what} must be a whole number from ${min} to ${max}`, 422);
  return v as number;
};
const amount = (v: unknown, what: string) => {
  if (typeof v !== "string" || !isMoney(v)) throw new ApiError(`${what}: enter an amount like 2000.00`, 422);
  return normalise(v);
};
const bool = (v: unknown) => {
  if (typeof v !== "boolean") throw new ApiError("Expected yes or no", 422);
  return v;
};

export async function updateOrgSettings(entityId: string, section: Section, values: Record<string, unknown>, reason: string, actor: Actor, auth: SessionAuthState) {
  const why = reason.trim();
  if (why.length < 5) throw new ApiError("Give a reason for the change (it goes in the audit log)", 422);
  if (!hasFreshApproval(auth)) throw new ApiError("Enter your approval PIN to change settings", 403, "PIN_REQUIRED");
  const before = (await getOrgSettings(entityId))[section] as Record<string, unknown>;
  const changed = Object.keys(before).filter((k) => k in values && JSON.stringify(before[k]) !== JSON.stringify(values[k]));
  if (!changed.length) throw new ApiError("Nothing changed", 409);
  const v = values;

  switch (section) {
    case "organisation": {
      const fixed = ["name", "entityCode", "baseCurrency", "timezone", "fiscalYearStartMonth"].filter((k) => changed.includes(k));
      if (fixed.length) throw new ApiError("The organisation's name, code, currency, time zone and financial year are set when the books are created", 409, "FIXED_SETTING");
      const style = v.receiptStyle ?? "classic";
      if (!["classic", "brand", "slip"].includes(String(style))) throw new ApiError("Choose a receipt style", 422);
      const email = String(v.email ?? "").trim();
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError("Check the email address", 422);
      await setSetting(entityId, PROFILE, { legalName: String(v.legalName ?? "").trim(), tin: String(v.tin ?? "").trim(), address: String(v.address ?? "").trim(), email, receiptStyle: style }, actor, why);
      break;
    }
    case "approvals":
      throw new ApiError("Approval limits are part of the approval policies. Change them there, so every request follows the new limits.", 409, "APPROVALS_IN_POLICY");
    case "payments": {
      const payment = await read(entityId, PAYMENT_POLICY_SETTING, DEFAULT_PAYMENT_POLICY);
      if (changed.includes("dualReleaseAbove")) await setSetting(entityId, PAYMENT_POLICY_SETTING, { ...payment, dualReleaseAbove: amount(v.dualReleaseAbove, "Two people release above") }, actor, why);
      if (changed.includes("coolingOffHours")) await setSetting(entityId, VENDOR_POLICY_SETTING, { coolingOffHours: int(v.coolingOffHours, 0, 168, "Waiting time for new bank details") }, actor, why);
      if (changed.some((k) => ["paystackEnabled", "manualTransfersEnabled", "dailyDigest"].includes(k))) {
        await setSetting(entityId, PAYMENT_OPTIONS, { paystackEnabled: bool(v.paystackEnabled), manualTransfersEnabled: bool(v.manualTransfersEnabled), dailyDigest: bool(v.dailyDigest) }, actor, why);
      }
      break;
    }
    case "claims":
      await setSetting(
        entityId,
        CLAIM_POLICY_SETTING,
        { receiptRequiredAbove: amount(v.receiptRequiredAbove, "Receipt needed above"), maxReceiptAgeDays: int(v.maxAgeDays, 7, 365, "Oldest receipt accepted (days)"), financeReviewAbove: amount(v.financeReviewAbove, "Finance checks claims above") },
        actor,
        why,
      );
      break;
    case "advances": {
      const defaultDueDays = int(v.defaultDays, 1, 180, "Days to account for an advance");
      const maxDueDays = int(v.maxDays, 1, 365, "Longest time allowed");
      if (defaultDueDays > maxDueDays) throw new ApiError("The usual time can't be longer than the longest allowed", 422);
      await setSetting(entityId, ADVANCE_POLICY_SETTING, { defaultDueDays, maxDueDays, graceDays: int(v.graceDays, 0, 30, "Grace days") }, actor, why);
      break;
    }
    case "security": {
      const pinLengths = String(v.pinLengths);
      if (!["4_or_6", "6_only"].includes(pinLengths)) throw new ApiError("Choose the PIN length", 422);
      await setSetting(entityId, SECURITY, { pinLengths, pinLockAttempts: int(v.pinLockAttempts, 3, 10, "Wrong PINs before locking"), pinLockMinutes: int(v.pinLockMinutes, 1, 1440, "Lock for (minutes)"), idleTimeoutMinutes: int(v.idleTimeoutMinutes, 5, 240, "Sign out after (minutes idle)") }, actor, why);
      break;
    }
    case "gtai":
      await setSetting(entityId, GTAI, { enabled: bool(v.enabled), staffAccess: bool(v.staffAccess), showFigures: bool(v.showFigures) }, actor, why);
      break;
    default:
      throw new ApiError("Unknown settings section", 400);
  }
  return getOrgSettings(entityId);
}

// ─── Audit trail ────────────────────────────────────────────────────────────

const describe = (e: typeof AuditEvents.$inferSelect): string | null => {
  const pick = (o: unknown) => (o && typeof o === "object" ? o : null);
  const after = pick(e.after) as Record<string, unknown> | null;
  const meta = pick(e.metadata) as Record<string, unknown> | null;
  const src = after ?? meta;
  if (!src) return null;
  const keys = ["number", "receiptNo", "amount", "status", "reference", "payer", "memo", "value"].filter((k) => k in src);
  if (!keys.length) return null;
  return keys.map((k) => `${k}: ${typeof src[k] === "object" ? JSON.stringify(src[k]) : String(src[k])}`).join(" · ").slice(0, 300);
};

/** Finance's audit events, newest first, and whether the whole chain still checks out. */
/**
 * Finance's audit log, newest first. Either a page at a time (`page`, with
 * optional `from`/`to` days, both included, UTC — Ghana time — and a search
 * `q` across the action, who, what and why), or the older cursor style
 * (`limit` + `beforeSeq`).
 */
export async function financeAuditLog(params: { limit?: number; beforeSeq?: number; page?: number; pageSize?: number; from?: string; to?: string; q?: string }) {
  const paged = params.page !== undefined;
  const limit = paged ? Math.min(Math.max(params.pageSize ?? 20, 1), 500) : Math.min(Math.max(params.limit ?? 200, 1), 500);
  const page = Math.max(params.page ?? 1, 1);
  const filters: SQL[] = [eq(AuditEvents.module, "finance")];
  if (params.beforeSeq) filters.push(lt(AuditEvents.seq, params.beforeSeq));
  if (params.from) filters.push(gte(AuditEvents.occurredAt, new Date(`${params.from}T00:00:00Z`)));
  if (params.to) {
    const end = new Date(`${params.to}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    filters.push(lt(AuditEvents.occurredAt, end));
  }
  const q = params.q?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    filters.push(
      or(
        ilike(AuditEvents.action, like),
        ilike(AuditEvents.actorLabel, like),
        ilike(AuditEvents.resourceType, like),
        ilike(AuditEvents.resourceId, like),
        ilike(AuditEvents.reason, like),
        inArray(AuditEvents.actorId, dbClient.db.select({ id: Constituents.id }).from(Constituents).where(ilike(sql`${Constituents.firstName} || ' ' || ${Constituents.lastName}`, like))),
      )!,
    );
  }
  const where = and(...filters);
  const [rows, totalRows] = await Promise.all([
    dbClient.db.select().from(AuditEvents).where(where).orderBy(desc(AuditEvents.seq)).limit(limit).offset(paged ? (page - 1) * limit : 0),
    paged ? dbClient.db.select({ n: count() }).from(AuditEvents).where(where) : Promise.resolve(null),
  ]);
  const actorIds = [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x))];
  const names = actorIds.length
    ? new Map((await dbClient.db.select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, actorIds))).map((c) => [c.id, `${c.first} ${c.last}`]))
    : new Map<string, string>();
  const chain = await verifyAuditChain();
  return {
    events: rows.map((e) => ({
      id: e.id,
      seq: e.seq,
      at: e.occurredAt.toISOString(),
      actor: e.actorId ?? e.actorLabel ?? "System",
      actorName: e.actorId ? (names.get(e.actorId) ?? e.actorLabel ?? "Someone") : (e.actorLabel ?? "System"),
      action: e.action,
      target: e.resourceType ? `${e.resourceType}${e.resourceId ? ` ${e.resourceId}` : ""}` : "",
      detail: describe(e),
      reason: e.reason,
      hash: e.hash ?? "",
    })),
    intact: chain.ok,
    nextBeforeSeq: rows.length === limit ? rows[rows.length - 1].seq : null,
    ...(totalRows ? { total: Number(totalRows[0].n), page, pageSize: limit } : {}),
  };
}
