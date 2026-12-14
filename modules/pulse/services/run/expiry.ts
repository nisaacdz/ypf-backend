/**
 * The expiry calendar: domains, certificates, API keys, tokens and contracts.
 * Certificates of registered https services are read by the checker (`source: auto`); the rest are entered by people.
 * Warnings at 30, 7 and 1 day (and once expired) go through the alert hub.
 */
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { PulseExpiries } from "../../db/schema";
import { raiseAlert, resolveAlert } from "../alertHub";
import { auditPulse, DAY, iso, notFound, type Caller } from "./common";

export const EXPIRY_KINDS = ["domain", "certificate", "api_key", "oauth_token", "contract"] as const;
export const ExpiryInput = z.object({
  kind: z.enum(EXPIRY_KINDS),
  name: z.string().trim().min(3, "Add a name").max(120),
  owner: z.uuid().nullable().optional(),
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date"),
  note: z.string().trim().max(300).default(""),
});
export type ExpiryInputT = z.infer<typeof ExpiryInput>;

const at = (day: string) => new Date(`${day}T12:00:00Z`);
const daysLeft = (d: Date) => Math.ceil((d.getTime() - Date.now()) / DAY);
const TIERS = [1, 7, 30] as const;
const tierOf = (n: number): (typeof TIERS)[number] | null => (n <= 1 ? 1 : n <= 7 ? 7 : n <= 30 ? 30 : null);
const keyOf = (id: string, tier: number) => `expiry:${id}:${tier}`;

export interface ExpiryDto { id: string; kind: (typeof EXPIRY_KINDS)[number]; name: string; owner: string; expiresAt: string; source: "auto" | "manual"; link: string | null; note: string }
const dto = (r: typeof PulseExpiries.$inferSelect): ExpiryDto => ({ id: r.id, kind: r.kind as ExpiryDto["kind"], name: r.name, owner: r.ownerId ?? "", expiresAt: r.expiresAt.toISOString(), source: r.source as "auto" | "manual", link: r.link, note: r.note });

export async function listExpiries(): Promise<ExpiryDto[]> {
  return (await dbClient.db.select().from(PulseExpiries).orderBy(PulseExpiries.expiresAt)).map(dto);
}

/** Called by the checker whenever it reads a certificate. */
export async function recordCertificate(svc: { name: string; ownerId: string | null; url: string | null }, host: string, ends: Date): Promise<void> {
  await dbClient.db.execute(sql`
    INSERT INTO pulse.expiries (kind, name, owner_id, expires_at, source, host, link, note)
    VALUES ('certificate', ${`Certificate · ${host}`}, ${svc.ownerId}, ${ends}, 'auto', ${host}, ${svc.url}, ${`Read from ${svc.name}`})
    ON CONFLICT (kind, host) WHERE source = 'auto' DO UPDATE SET expires_at = EXCLUDED.expires_at, owner_id = coalesce(pulse.expiries.owner_id, EXCLUDED.owner_id), updated_at = now()`);
}

export async function addExpiry(caller: Caller, input: ExpiryInputT): Promise<ExpiryDto> {
  const when = at(input.expiresAt);
  if (Number.isNaN(when.getTime())) throw new ApiError("That isn't a real date", 422);
  const [row] = await dbClient.db.transaction(async (tx) => {
    const r = await tx.insert(PulseExpiries).values({ kind: input.kind, name: input.name, ownerId: input.owner ?? caller.constituentId ?? null, expiresAt: when, source: "manual", note: input.note, createdBy: caller.constituentId ?? null }).returning();
    await auditPulse(tx, caller, "expiry.added", { type: "expiry", id: r[0].id }, { kind: input.kind, name: input.name, expiresAt: input.expiresAt });
    return r;
  });
  await syncExpiryAlerts();
  return dto(row);
}

export async function renewExpiry(caller: Caller, id: string, newDay: string): Promise<ExpiryDto> {
  const [cur] = await dbClient.db.select().from(PulseExpiries).where(eq(PulseExpiries.id, id));
  if (!cur) throw notFound("Expiry");
  if (cur.source === "auto") throw new ApiError("Pulse reads this one itself. It updates when the certificate is renewed.", 409, "AUTO_EXPIRY");
  const when = at(newDay);
  if (Number.isNaN(when.getTime()) || when.getTime() <= cur.expiresAt.getTime()) throw new ApiError("Choose a date after the current expiry", 422);
  const [row] = await dbClient.db.transaction(async (tx) => {
    const r = await tx.update(PulseExpiries).set({ expiresAt: when, note: `Renewed on ${new Date().toISOString().slice(0, 10)}`, updatedAt: new Date() }).where(eq(PulseExpiries.id, id)).returning();
    await auditPulse(tx, caller, "expiry.renewed", { type: "expiry", id }, { name: cur.name, from: iso(cur.expiresAt), to: newDay });
    return r;
  });
  await syncExpiryAlerts();
  return dto(row);
}

/** Raises the tightest warning each item has earned and clears the rest. Safe to run as often as you like. */
export async function syncExpiryAlerts(): Promise<{ open: number }> {
  const all = await dbClient.db.select().from(PulseExpiries);
  let open = 0;
  for (const x of all) {
    const n = daysLeft(x.expiresAt);
    const tier = tierOf(n);
    for (const t of TIERS) if (t !== tier) await resolveAlert(keyOf(x.id, t), "No longer due that soon");
    if (!tier) continue;
    open++;
    await raiseAlert({
      kind: "expiry", severity: tier === 1 ? "critical" : tier === 7 ? "high" : "medium",
      title: n < 0 ? `${x.name} expired ${-n} day${n === -1 ? "" : "s"} ago` : n === 0 ? `${x.name} expires today` : `${x.name} expires in ${n} day${n === 1 ? "" : "s"}`,
      detail: x.note || undefined, subject: { type: "expiry", id: x.id }, dedupeKey: keyOf(x.id, tier), href: "/credits#expiries",
    });
  }
  return { open };
}
