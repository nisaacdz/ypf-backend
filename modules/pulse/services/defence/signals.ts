/**
 * Signals: the small facts detection works from (a failed sign-in, a bad webhook signature, a burst of 404s).
 * Kept 90 days, no request bodies, no passwords, no full sign-in names for people who don't exist (only a
 * masked form), and written in batches so a flood of requests can't flood the database.
 */
import { createHash } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import schema from "@/db/schema";
import { onSecuritySignal, type SecuritySignal } from "@/shared/security/signalHooks";
import { PulseSignals } from "../../db/schema/security";
import { DAY } from "./common";
import { normaliseIp } from "./cidr";

export const SIGNAL_KINDS = {
  LOGIN_FAILED: "auth.login_failed",
  LOGIN_OK: "auth.login_ok",
  RESET_REQUESTED: "auth.password_reset_requested",
  WEBHOOK_FAILED: "webhook.signature_failed",
  RATE_LIMITED: "edge.rate_limited",
  NOT_FOUND: "edge.not_found",
  DENIED: "edge.denied",
  VOLUME: "edge.volume",
  DOWNLOAD: "edge.download",
  HONEY: "edge.honey",
} as const;

const MAX_BUFFER = 2_000;
let buffer: (typeof PulseSignals.$inferInsert)[] = [];
let unsub: (() => void) | null = null;
let timer: NodeJS.Timeout | null = null;

/** "selasi.agbeko@ypfafrica.org" -> "se***@ypfafrica.org". Also used for sign-in names that may be a typed password. */
export function maskIdentifier(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  const [name, domain] = v.split("@");
  if (domain === undefined) return v.length <= 3 ? "***" : `${v.slice(0, 2)}***`;
  return `${name.slice(0, 2)}***@${domain.slice(0, 60)}`;
}
export const identifierHash = (raw: string): string => createHash("sha256").update(raw.trim().toLowerCase()).digest("hex").slice(0, 16);

/** Adds a signal to the write buffer (flushed within seconds). Safe to call from anywhere; never throws. */
export function recordSignal(s: SecuritySignal & { at?: Date }): void {
  if (buffer.length >= MAX_BUFFER) return;
  const sign = s.kind.startsWith("auth.");
  buffer.push({
    at: s.at ?? new Date(),
    kind: s.kind,
    ip: s.ip ? normaliseIp(s.ip) : null,
    accountId: s.accountId ?? null,
    identifier: sign ? maskIdentifier(s.identifier) : (s.identifier?.slice(0, 120) ?? null),
    userAgent: s.userAgent?.slice(0, 200) ?? null,
    data: { ...(s.data ?? {}), ...(sign && s.identifier ? { idHash: identifierHash(s.identifier) } : {}), ...(sign && s.identifier ? { lookup: s.identifier.trim().toLowerCase().slice(0, 200) } : {}) },
  });
}

/** Writes the buffer. For failed sign-ins it looks up who the typed name belongs to (if anyone) and drops the typed name. */
export async function flushSignals(): Promise<number> {
  if (buffer.length === 0) return 0;
  const batch = buffer;
  buffer = [];
  try {
    const lookups = [...new Set(batch.map((b) => (b.data as { lookup?: string }).lookup).filter((x): x is string => !!x))];
    const owners = new Map<string, string>();
    if (lookups.length) {
      const list = sql.join(lookups.map((l) => sql`${l}`), sql`, `);
      const rows = await dbClient.db
        .select({ id: schema.Users.constituentId, email: schema.Users.email, username: schema.Users.username })
        .from(schema.Users)
        .where(sql`lower(${schema.Users.email}) IN (${list}) OR lower(${schema.Users.username}) IN (${list})`);
      for (const r of rows) {
        if (r.email) owners.set(r.email.toLowerCase(), r.id);
        if (r.username) owners.set(r.username.toLowerCase(), r.id);
      }
    }
    const rows = batch.map((b) => {
      const { lookup, ...data } = b.data as { lookup?: string } & Record<string, unknown>;
      return { ...b, accountId: b.accountId ?? (lookup ? (owners.get(lookup) ?? null) : null), data };
    });
    await dbClient.db.insert(PulseSignals).values(rows);
    return rows.length;
  } catch (err) {
    logger.warn({ err, dropped: batch.length }, "Pulse could not write security signals");
    return 0;
  }
}

/** Starts listening for signals from sign-in and webhooks, and flushing every 10 seconds. Safe to call twice. */
export function startSignalCollector(): void {
  if (!unsub) unsub = onSecuritySignal((s) => recordSignal(s));
  if (!timer) {
    timer = setInterval(() => void flushSignals(), 10_000);
    timer.unref();
  }
}

/** Trims signals past retention (90 days). */
export async function pruneSignals(): Promise<number> {
  const rows = await dbClient.db.delete(PulseSignals).where(lt(PulseSignals.at, new Date(Date.now() - 90 * DAY))).returning({ id: PulseSignals.id });
  return rows.length;
}
