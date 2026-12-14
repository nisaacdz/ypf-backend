/** Shared bits of the Pulse run services: who is calling, audit, plain-SQL helpers, small formatters. */
import { sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, systemActor, type Actor, type DbOrTx, type RequestContext, type Subject } from "@/modules/core/public";
import { PulseRoles } from "../../policies";

export interface Caller {
  actor: Actor;
  request?: RequestContext;
  constituentId?: string;
}
export const systemCaller = (name = "pulse"): Caller => ({ actor: systemActor(name) });

/** One audit row in module "pulse" (inside the caller's transaction when there is one). */
export async function auditPulse(db: DbOrTx, caller: Caller, action: string, resource: { type: string; id: string }, detail: Record<string, unknown> = {}, reason?: string) {
  await recordAuditEvent(db, { actor: caller.actor, module: "pulse", action, resource, after: detail, reason, request: caller.request });
}

/** Rows of a raw query. */
export async function rows<T>(q: SQL, db: DbOrTx = dbClient.db): Promise<T[]> {
  return (await db.execute(q)) as unknown as T[];
}

/** Lead and analyst manage every service; an engineer manages the ones they own. */
export function managesAll(subject: Subject): boolean {
  return subject.grants.some((g) => g.role === PulseRoles.LEAD || g.role === PulseRoles.ANALYST);
}
export function requireOwnerOrBroad(subject: Subject, ownerId: string | null, who: string): void {
  if (managesAll(subject) || ownerId === who) return;
  throw new ApiError("Engineers manage only the services they own. Ask the lead or an analyst.", 403, "NOT_YOUR_SERVICE");
}

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
export const num = (v: string | number | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));
export const round1 = (n: number) => Math.round(n * 10) / 10;
export const ghs = (n: number) => n.toFixed(2);
export const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

export const dayKey = (d: Date) => d.toISOString().slice(0, 10);
export const notFound = (what: string) => new ApiError(`${what} not found`, 404, "NOT_FOUND");

/** `IN (...)` list of uuids (drizzle spreads a JS array into a tuple, so ANY(array) doesn't work). Callers return early when empty. */
export const uuidList = (ids: string[]): SQL => sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);

/** Staff names for the screens (id → full name). */
export async function namesOf(ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return {};
  const out = await rows<{ id: string; name: string }>(sql`SELECT id, trim(coalesce(preferred_name, first_name) || ' ' || last_name) AS name FROM core.constituents WHERE id IN (${uuidList(want)})`);
  return Object.fromEntries(out.map((r) => [r.id, r.name]));
}
