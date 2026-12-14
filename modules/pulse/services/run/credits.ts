/** Credits and quotas: readings, forecasts, low-balance alerts, thresholds, top-ups and "ask Finance". */
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { publishEvent } from "@/modules/core/public";
import { PulseProviderReadings, PulseProviderTopups, PulseProviders, PulseTopupRequests } from "../../db/schema";
import { raiseAlert, resolveAlert } from "../alertHub";
import { auditPulse, DAY, MIN, notFound, num, rows, type Caller } from "./common";
import { readAiCore, readAiStudio, readEmail, readPaystack, readSms, readStorage, type ProviderRow, type Reading } from "./providers";

type Level = "ok" | "warn" | "critical" | "unknown";
export interface Forecast { avg: number; daysLeft: number | null; used: number | null; projected: number | null; level: Level }

const mean = (a: (number | null)[]) => { const v = a.filter((x): x is number => x !== null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0; };

/** Pure: how worried to be. Balance providers count days left; quotas and spend count how much is used; storage counts days until full. */
export function forecastOf(p: { mode: string; kind: string; warnDays: number; criticalDays: number; floor: number | null }, r: Reading, now = new Date()): Forecast {
  const avg = mean(r.dailyUse);
  if (r.balance === null) return { avg, daysLeft: null, used: null, projected: null, level: "unknown" };
  if (p.mode === "balance") {
    const daysLeft = avg > 0 ? r.balance / avg : null;
    let level: Level = daysLeft === null ? "ok" : daysLeft <= p.criticalDays ? "critical" : daysLeft <= p.warnDays ? "warn" : "ok";
    if (p.floor !== null && r.balance < p.floor) level = r.balance <= 0 ? "critical" : "warn";
    return { avg, daysLeft, used: null, projected: null, level };
  }
  if (p.mode === "quota") {
    const used = r.limit ? r.balance / r.limit : null;
    const failed = Number(r.extra["Failed today"] ?? 0);
    const level: Level = used !== null && used >= 0.95 ? "critical" : (used !== null && used >= 0.8) || failed >= 25 ? "warn" : "ok";
    return { avg, daysLeft: null, used, projected: null, level };
  }
  if (p.kind === "storage") {
    const daysLeft = r.limit && avg > 0 ? (r.limit - r.balance) / avg : null;
    const full = r.limit ? r.balance / r.limit : null;
    const level: Level = (full !== null && full >= 0.95) || (daysLeft !== null && daysLeft <= p.criticalDays) ? "critical" : (full !== null && full >= 0.8) || (daysLeft !== null && daysLeft <= p.warnDays) ? "warn" : "ok";
    return { avg, daysLeft, used: full, projected: null, level };
  }
  const left = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate();
  const projected = r.balance + avg * left;
  const used = r.limit ? r.balance / r.limit : null;
  const level: Level = used !== null && used >= 0.95 ? "critical" : used !== null && (used >= 0.8 || projected > (r.limit ?? Infinity)) ? "warn" : "ok";
  return { avg, daysLeft: null, used, projected, level };
}

export interface ProviderDto {
  id: string; key: string; kind: "sms" | "email" | "paystack" | "ai" | "storage" | "cloud"; name: string; unit: string; mode: "balance" | "quota" | "spend";
  balance: number; known: boolean; limit: number | null; hasApi: boolean; connected: boolean; estimated: boolean; note: string | null;
  warnDays: number; criticalDays: number; quota: number | null; floor: number | null;
  dailyUse: (number | null)[]; extra: Record<string, string | number>; topups: { at: string; amount: string; units: number; by: string }[]; readAt: string; f: Forecast;
}

const asRow = (p: typeof PulseProviders.$inferSelect): ProviderRow => ({ key: p.key, quota: p.quota === null ? null : Number(p.quota), floor: p.floorValue === null ? null : Number(p.floorValue) });

async function readOne(p: typeof PulseProviders.$inferSelect): Promise<Reading> {
  try { return await readRaw(p); } catch (e) {
    logger.warn({ err: (e as Error).message, provider: p.key }, "Provider reading failed");
    return { balance: null, limit: null, estimated: false, hasApi: false, connected: false, note: "Pulse couldn't read this just now. It will try again.", dailyUse: Array(14).fill(null), extra: {} };
  }
}
async function readRaw(p: typeof PulseProviders.$inferSelect): Promise<Reading> {
  const row = asRow(p);
  const topups = (await dbClient.db.select().from(PulseProviderTopups).where(eq(PulseProviderTopups.providerId, p.id))).map((t) => ({ at: t.at, units: Number(t.units) }));
  switch (p.key) {
    case "sms": return readSms(row, topups);
    case "email": return readEmail(row);
    case "paystack": return readPaystack(row);
    case "ai_studio": return readAiStudio(row);
    case "ai_core": return readAiCore(row);
    case "storage": {
      const h = await dbClient.db.select().from(PulseProviderReadings).where(eq(PulseProviderReadings.providerId, p.id)).orderBy(desc(PulseProviderReadings.at)).limit(400);
      return readStorage(row, h.filter((x) => x.at.getTime() > Date.now() - 15 * DAY).map((x) => ({ at: x.at, balance: Number(x.balance) })));
    }
    default: return { balance: null, limit: null, estimated: false, hasApi: false, connected: false, note: "Not connected.", dailyUse: [], extra: {} };
  }
}

/** Reads the provider (or reuses a reading younger than `maxAgeMs`) and keeps the alert in step. */
async function current(p: typeof PulseProviders.$inferSelect, maxAgeMs: number): Promise<{ reading: Reading; at: Date }> {
  const [last] = await dbClient.db.select().from(PulseProviderReadings).where(eq(PulseProviderReadings.providerId, p.id)).orderBy(desc(PulseProviderReadings.at)).limit(1);
  const stored = last?.extra as { reading?: Reading } | undefined;
  if (last && stored?.reading && Date.now() - last.at.getTime() < maxAgeMs && last.at.getTime() > p.updatedAt.getTime()) return { reading: stored.reading, at: last.at };
  const reading = await readOne(p);
  const [ins] = await dbClient.db.insert(PulseProviderReadings).values({ providerId: p.id, balance: String(reading.balance ?? 0), estimated: reading.estimated, source: reading.hasApi && reading.connected ? "api" : reading.estimated ? "estimate" : "none", extra: { reading } }).returning({ at: PulseProviderReadings.at });
  await syncCreditAlert(p, reading).catch((e) => logger.warn({ err: e, provider: p.key }, "Credit alert could not be updated"));
  return { reading, at: ins.at };
}

async function syncCreditAlert(p: typeof PulseProviders.$inferSelect, r: Reading) {
  const f = forecastOf({ mode: p.mode, kind: p.kind, warnDays: p.warnDays, criticalDays: p.criticalDays, floor: p.floorValue === null ? null : Number(p.floorValue) }, r);
  const key = `credit:${p.key}`;
  if (f.level === "ok" || f.level === "unknown") return resolveAlert(key, "Back to normal");
  const days = f.daysLeft !== null ? `about ${Math.floor(f.daysLeft)} day${Math.floor(f.daysLeft) === 1 ? "" : "s"} left` : f.used !== null ? `${Math.round(f.used * 100)}% used` : "running low";
  await raiseAlert({ kind: "credit", severity: f.level === "critical" ? "critical" : "medium", title: `${p.name}: ${days}`, detail: p.kind === "sms" || p.kind === "paystack" ? "Top up before it runs out, or ask Finance from the Credits page." : undefined, subject: { type: "provider", id: p.key }, dedupeKey: key, href: "/credits" });
}

export async function listProviders(opts: { maxAgeMs?: number } = {}): Promise<ProviderDto[]> {
  const all = await dbClient.db.select().from(PulseProviders).orderBy(PulseProviders.name);
  const order = ["sms", "email", "paystack", "ai_studio", "ai_core", "storage"];
  all.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  const reqs = await dbClient.db.select().from(PulseTopupRequests).where(sql`${PulseTopupRequests.at} > now() - interval '14 days'`).orderBy(desc(PulseTopupRequests.at));
  return Promise.all(all.map(async (p) => {
    const { reading, at } = await current(p, opts.maxAgeMs ?? 10 * MIN);
    const tops = await dbClient.db.select().from(PulseProviderTopups).where(eq(PulseProviderTopups.providerId, p.id)).orderBy(desc(PulseProviderTopups.at)).limit(5);
    const extra = { ...reading.extra };
    const req = reqs.find((r) => r.providerId === p.id);
    if (req) extra["Top-up requested"] = `${req.ref} · GHS ${num(req.amountGhs).toFixed(2)} · sent to Finance`;
    return {
      id: p.id, key: p.key, kind: p.kind as ProviderDto["kind"], name: p.name, unit: p.unit, mode: p.mode as ProviderDto["mode"],
      balance: reading.balance ?? 0, known: reading.balance !== null, limit: reading.limit, hasApi: reading.hasApi, connected: reading.connected, estimated: reading.estimated, note: reading.note,
      warnDays: p.warnDays, criticalDays: p.criticalDays, quota: p.quota === null ? null : Number(p.quota), floor: p.floorValue === null ? null : Number(p.floorValue),
      dailyUse: reading.dailyUse, extra, topups: tops.map((t) => ({ at: t.at.toISOString(), amount: t.amountGhs ? `GHS ${num(t.amountGhs).toFixed(2)}` : "—", units: Number(t.units), by: t.by ?? "" })),
      readAt: at.toISOString(), f: forecastOf({ mode: p.mode, kind: p.kind, warnDays: p.warnDays, criticalDays: p.criticalDays, floor: p.floorValue === null ? null : Number(p.floorValue) }, reading),
    };
  }));
}

export const TopupInput = z.object({ units: z.number().positive().max(1e9), amount: z.number().positive().max(1e7).nullable().default(null) });
export async function recordTopup(caller: Caller, providerId: string, input: z.infer<typeof TopupInput>) {
  const [p] = await dbClient.db.select().from(PulseProviders).where(eq(PulseProviders.id, providerId));
  if (!p) throw notFound("Provider");
  if (p.kind !== "sms" && p.kind !== "paystack") throw new ApiError("Top-ups are recorded for SMS credit and Paystack only.", 422);
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(PulseProviderTopups).values({ providerId, units: String(input.units), amountGhs: input.amount === null ? null : input.amount.toFixed(2), by: caller.constituentId ?? null });
    await auditPulse(tx, caller, "topup.recorded", { type: "provider", id: p.key }, { units: input.units, amountGhs: input.amount });
  });
  await current(p, 0);
}

export const ThresholdInput = z.object({ warnDays: z.number().int().min(0).max(365), criticalDays: z.number().int().min(0).max(365), quota: z.number().min(0).nullable().optional(), floor: z.number().min(0).nullable().optional() })
  .refine((v) => v.criticalDays <= v.warnDays, { message: "The critical level must be lower than the warning level" });
export async function saveThresholds(caller: Caller, providerId: string, input: z.infer<typeof ThresholdInput>) {
  const [p] = await dbClient.db.select().from(PulseProviders).where(eq(PulseProviders.id, providerId));
  if (!p) throw notFound("Provider");
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseProviders).set({ warnDays: input.warnDays, criticalDays: input.criticalDays, ...(input.quota !== undefined && { quota: input.quota === null ? null : String(input.quota) }), ...(input.floor !== undefined && { floorValue: input.floor === null ? null : String(input.floor) }), updatedBy: caller.constituentId ?? null, updatedAt: new Date() }).where(eq(PulseProviders.id, providerId));
    await auditPulse(tx, caller, "provider.thresholds_saved", { type: "provider", id: p.key }, { ...input });
  });
  const [fresh] = await dbClient.db.select().from(PulseProviders).where(eq(PulseProviders.id, providerId));
  await current(fresh, 0);
}

/**
 * "Ask Finance": Finance's spend requests need an account and budget lines only Finance can choose, so Pulse does
 * not create one. It records the request (with today's numbers), tells the audit trail and publishes
 * `pulse.topup.requested` on the event bus for Finance to pick up. Pulse never pays for anything.
 */
export const TopupRequestInput = z.object({ amount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, "Enter an amount like 600.00").refine((v) => Number(v) > 0, "Enter an amount like 600.00") });
export async function requestTopup(caller: Caller, providerId: string, amount: string): Promise<string> {
  const [p] = await dbClient.db.select().from(PulseProviders).where(eq(PulseProviders.id, providerId));
  if (!p) throw notFound("Provider");
  if (p.kind !== "sms" && p.kind !== "paystack") throw new ApiError("Top-up requests are for SMS credit and Paystack only.", 422);
  const { reading } = await current(p, 10 * MIN);
  const f = forecastOf({ mode: p.mode, kind: p.kind, warnDays: p.warnDays, criticalDays: p.criticalDays, floor: p.floorValue === null ? null : Number(p.floorValue) }, reading);
  return dbClient.db.transaction(async (tx) => {
    const [{ n }] = await rows<{ n: string }>(sql`SELECT count(*) + 1 AS n FROM pulse.topup_requests`, tx);
    const ref = `PULSE-TU-${String(1000 + Number(n)).padStart(4, "0")}`;
    const forecast = { balance: reading.balance, unit: p.unit, avgPerDay: Math.round(f.avg), daysLeft: f.daysLeft === null ? null : Math.floor(f.daysLeft), level: f.level };
    const [r] = await tx.insert(PulseTopupRequests).values({ ref, providerId, amountGhs: amount, forecast, requestedBy: caller.constituentId ?? null }).returning({ id: PulseTopupRequests.id });
    await publishEvent(tx, { type: "pulse.topup.requested", aggregate: { type: "pulse_topup_request", id: r.id }, payload: { ref, provider: p.name, amountGhs: amount, currency: "GHS", forecast }, actor: caller.actor });
    await auditPulse(tx, caller, "topup.requested", { type: "provider", id: p.key }, { ref, amountGhs: amount, forecast });
    return ref;
  });
}

/** Hourly: take every reading (keeps history for the forecast), expiry and credit alerts in step. */
export async function readAllNow(): Promise<number> {
  const all = await dbClient.db.select().from(PulseProviders);
  for (const p of all) await current(p, 0).catch((e) => logger.warn({ err: (e as Error).message, provider: p.key }, "Provider reading failed"));
  await dbClient.db.execute(sql`DELETE FROM pulse.provider_readings WHERE at < now() - interval '45 days'`);
  return all.length;
}
