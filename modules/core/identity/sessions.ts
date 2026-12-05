/**
 * Server-side sessions.
 *
 * The access-token cookie is still a signed JWT (so existing UMS code keeps
 * working), but it now carries `sid`, and every request checks that the
 * session row is live. Logging out, a password reset, an admin revoke or an
 * HR termination ends the session for every app (UMS, Finance, HR share the
 * `.ypfafrica.org` cookie) within SESSION_CACHE_TTL_MS.
 */
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Request } from "express";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { AuthSessions } from "../db/schema";
import type { DbOrTx } from "../db/types";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { publishEvent } from "../events/eventBus";
import { ANONYMOUS_AUTH, computeAal, type SessionAuthState } from "./assurance";

export const SESSION_SLIDING_MS = 3 * 24 * 3600_000; // matches the 3-day access cookie
export const SESSION_MAX_MS = 30 * 24 * 3600_000; // hard cap regardless of activity
const SESSION_CACHE_TTL_MS = 10_000;
const TOUCH_THROTTLE_MS = 60_000;

export type SessionRow = typeof AuthSessions.$inferSelect;

// Tiny in-process cache so every request doesn't hit Postgres. Revocations
// clear the entry locally. Other instances see them within the TTL.
const cache = new Map<string, { row: SessionRow; at: number }>();

function cacheGet(id: string): SessionRow | undefined {
  const hit = cache.get(id);
  if (!hit) return undefined;
  if (Date.now() - hit.at > SESSION_CACHE_TTL_MS) {
    cache.delete(id);
    return undefined;
  }
  return hit.row;
}
function cacheSet(row: SessionRow) {
  if (cache.size > 10_000) cache.clear();
  cache.set(row.id, { row, at: Date.now() });
}
export function invalidateSessionCache(id?: string) {
  if (id) cache.delete(id);
  else cache.clear();
}

export function isSessionLive(row: SessionRow, now = new Date()): boolean {
  return (
    row.revokedAt === null &&
    row.expiresAt.getTime() > now.getTime() &&
    row.maxExpiresAt.getTime() > now.getTime()
  );
}

export async function createSession(
  input: { constituentId: string; userId: string; request?: RequestContext },
  db: DbOrTx = dbClient.db,
): Promise<SessionRow> {
  const now = Date.now();
  const [row] = await db
    .insert(AuthSessions)
    .values({
      constituentId: input.constituentId,
      userId: input.userId,
      expiresAt: new Date(now + SESSION_SLIDING_MS),
      maxExpiresAt: new Date(now + SESSION_MAX_MS),
      ip: input.request?.ip ?? null,
      userAgent: input.request?.userAgent?.slice(0, 500) ?? null,
    })
    .returning();
  await recordAuditEvent(db, {
    actor: { type: "USER", constituentId: input.constituentId },
    module: "core",
    action: "session.created",
    resource: { type: "session", id: row.id },
    request: input.request,
  });
  cacheSet(row);
  return row;
}

/** Returns the live session, or null if missing, revoked or expired. */
export async function getLiveSession(id: string): Promise<SessionRow | null> {
  let row = cacheGet(id);
  if (!row) {
    const [found] = await dbClient.db.select().from(AuthSessions).where(eq(AuthSessions.id, id));
    if (!found) return null;
    row = found;
    cacheSet(row);
  }
  return isSessionLive(row) ? row : null;
}

/** Updates last_seen (throttled). With `slide`, also extends expiry (token refresh). */
export async function touchSession(row: SessionRow, slide = false): Promise<void> {
  const now = Date.now();
  if (!slide && now - row.lastSeenAt.getTime() < TOUCH_THROTTLE_MS) return;
  const patch: Partial<SessionRow> = { lastSeenAt: new Date(now) };
  if (slide) {
    patch.expiresAt = new Date(Math.min(now + SESSION_SLIDING_MS, row.maxExpiresAt.getTime()));
  }
  try {
    const [updated] = await dbClient.db
      .update(AuthSessions)
      .set(patch)
      .where(and(eq(AuthSessions.id, row.id), isNull(AuthSessions.revokedAt)))
      .returning();
    if (updated) cacheSet(updated);
  } catch (err) {
    logger.warn({ err, sessionId: row.id }, "Failed to touch session");
  }
}

export async function markMfaVerified(
  db: DbOrTx,
  sessionId: string,
  method: "TOTP" | "RECOVERY_CODE",
): Promise<SessionRow | null> {
  const now = new Date();
  const [row] = await db
    .update(AuthSessions)
    .set({ mfaVerifiedAt: now, mfaMethod: method, lastSeenAt: now })
    .where(and(eq(AuthSessions.id, sessionId), isNull(AuthSessions.revokedAt)))
    .returning();
  // Don't cache inside an uncommitted transaction; callers call
  // invalidateSessionCache(id) after commit so the elevation is seen at once.
  invalidateSessionCache(sessionId);
  return row ?? null;
}

/** The approval PIN was just entered: good for one action in this session. */
export async function markApprovalPinEntered(db: DbOrTx, sessionId: string): Promise<SessionRow | null> {
  const now = new Date();
  const [row] = await db
    .update(AuthSessions)
    .set({ approvalPinAt: now, lastSeenAt: now })
    .where(and(eq(AuthSessions.id, sessionId), isNull(AuthSessions.revokedAt)))
    .returning();
  invalidateSessionCache(sessionId);
  return row ?? null;
}

// PINs used up but maybe not yet cleared in the database: a request arriving
// a moment later must not reuse them.
const usedPins = new Map<string, number>();

/** The action the PIN was entered for went through: the PIN is used up. */
export async function useUpApprovalPin(sessionId: string, enteredAt: Date): Promise<void> {
  if (usedPins.size > 10_000) usedPins.clear();
  usedPins.set(sessionId, enteredAt.getTime());
  await dbClient.db
    .update(AuthSessions)
    .set({ approvalPinAt: null })
    .where(and(eq(AuthSessions.id, sessionId), eq(AuthSessions.approvalPinAt, enteredAt)));
  invalidateSessionCache(sessionId);
}

export async function revokeSession(
  sessionId: string,
  reason: string,
  actor: Actor,
  request?: RequestContext,
): Promise<boolean> {
  const revoked = await dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .update(AuthSessions)
      .set({ revokedAt: new Date(), revokeReason: reason })
      .where(and(eq(AuthSessions.id, sessionId), isNull(AuthSessions.revokedAt)))
      .returning();
    invalidateSessionCache(sessionId);
    if (!row) return false;
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "session.revoked",
      resource: { type: "session", id: sessionId },
      reason,
      metadata: { constituentId: row.constituentId },
      request,
    });
    return true;
  });
  invalidateSessionCache(sessionId); // again after commit, in case a reader re-cached it
  return revoked;
}

/**
 * Ends every session a person has (optionally keeping one, e.g. the session
 * that just changed the password). Used for "log out everywhere", password
 * resets, MFA resets and HR terminations.
 */
export async function revokeAllSessions(
  db: DbOrTx,
  constituentId: string,
  reason: string,
  actor: Actor,
  options: { exceptSessionId?: string; request?: RequestContext } = {},
): Promise<number> {
  const conditions = [eq(AuthSessions.constituentId, constituentId), isNull(AuthSessions.revokedAt)];
  if (options.exceptSessionId) conditions.push(ne(AuthSessions.id, options.exceptSessionId));
  const rows = await db
    .update(AuthSessions)
    .set({ revokedAt: new Date(), revokeReason: reason })
    .where(and(...conditions))
    .returning({ id: AuthSessions.id });
  rows.forEach((r) => invalidateSessionCache(r.id));

  if (rows.length > 0) {
    await recordAuditEvent(db, {
      actor,
      module: "core",
      action: "session.revoked_all",
      resource: { type: "constituent", id: constituentId },
      reason,
      metadata: { count: rows.length, kept: options.exceptSessionId ?? null },
      request: options.request,
    });
    await publishEvent(db, {
      type: "core.sessions.revoked_all",
      aggregate: { type: "constituent", id: constituentId },
      payload: { count: rows.length, reason },
      actor,
    });
  }
  return rows.length;
}

export async function listSessions(constituentId: string): Promise<SessionRow[]> {
  return dbClient.db
    .select()
    .from(AuthSessions)
    .where(
      and(
        eq(AuthSessions.constituentId, constituentId),
        isNull(AuthSessions.revokedAt),
        sql`${AuthSessions.expiresAt} > now()`,
      ),
    )
    .orderBy(sql`${AuthSessions.lastSeenAt} DESC`)
    .limit(100);
}

// ─── Per-request auth state ─────────────────────────────────────────────────

const AUTH_STATE = Symbol("core.authState");
type WithAuth = Request & { [AUTH_STATE]?: SessionAuthState };

/** Called by the authenticate middleware once the session is validated. */
export function attachAuthState(req: Request, session: SessionRow | null): void {
  (req as WithAuth)[AUTH_STATE] = session
    ? {
        sessionId: session.id,
        aal: computeAal(session),
        mfaVerifiedAt: session.mfaVerifiedAt,
        approvalPinAt: session.approvalPinAt && usedPins.get(session.id) !== session.approvalPinAt.getTime() ? session.approvalPinAt : null,
      }
    : ANONYMOUS_AUTH;
}

/** Refreshes request state after a step-up within the same request. */
export function setAuthState(req: Request, state: SessionAuthState): void {
  (req as WithAuth)[AUTH_STATE] = state;
}

/** AAL and step-up state of the current request (AAL1 when unknown). */
export function getAuthState(req: Request): SessionAuthState {
  return (req as WithAuth)[AUTH_STATE] ?? ANONYMOUS_AUTH;
}
