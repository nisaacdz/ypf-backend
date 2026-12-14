/** Small helpers shared by the Pulse defence services: names, audit, time. */
import { inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { recordAuditEvent, systemActor, type Actor, type DbOrTx, type RequestContext } from "@/modules/core/public";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const SYSTEM: Actor = systemActor("pulse");

/** `{ id: "Full Name" }` for the people referenced on a screen (the front end shows names, never raw ids). */
export async function namesOf(ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (unique.length === 0) return {};
  const rows = await dbClient.db
    .select({ id: schema.Constituents.id, first: schema.Constituents.firstName, last: schema.Constituents.lastName, email: schema.Constituents.email })
    .from(schema.Constituents)
    .where(inArray(schema.Constituents.id, unique));
  return Object.fromEntries(rows.map((r) => [r.id, `${r.first ?? ""} ${r.last ?? ""}`.trim() || r.email || "Someone"]));
}

export async function auditPulse(
  db: DbOrTx,
  actor: Actor,
  action: string,
  resource: { type: string; id: string },
  extra: { before?: unknown; after?: unknown; metadata?: unknown; reason?: string; request?: RequestContext } = {},
): Promise<void> {
  await recordAuditEvent(db, { actor, module: "pulse", action, resource, ...extra });
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
export const userId = (a: Actor): string | null => (a.type === "USER" ? a.constituentId : null);

/** Hour of day in Accra (UTC+0 year round, so this is the UTC hour). Rules about "outside working hours" use it. */
export const accraHour = (d: Date): number => d.getUTCHours();

/** A safe SQL fragment for a list of text values in `IN (...)`. */
export const inList = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
