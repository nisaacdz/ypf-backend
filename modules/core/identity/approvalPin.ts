/**
 * The approval PIN: a personal 4- or 6-digit PIN that confirms approvals and
 * money movements, like a mobile-money PIN. Sign-in still uses the
 * authenticator; the authenticator is also how you create or reset the PIN.
 *
 * - Stored as a salted scrypt hash, field-encrypted, never returned.
 * - Obvious PINs (1234, 0000, 123456…) are refused.
 * - 5 wrong tries lock it for 15 minutes; resetting with the authenticator
 *   unlocks it.
 * - Entering it marks the session (core.auth_sessions.approval_pin_at); that
 *   covers one action for a short time (see assurance.ts hasFreshApproval).
 * - Create, change, reset and lock are audited.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { ApprovalPins } from "../db/schema";
import type { RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { getFieldEncryptor } from "../crypto";
import { markApprovalPinEntered } from "./sessions";

const scrypt = promisify(scryptCb) as (pin: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const HASH_CONTEXT = "core.approval_pins.hash";
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_MS = 15 * 60_000;

export interface PinStatus {
  set: boolean;
  length: 4 | 6 | null;
  setAt: Date | null;
  lockedUntil: Date | null;
  attemptsLeft: number;
}

const actorOf = (constituentId: string) => ({ type: "USER" as const, constituentId });

/** Why a PIN can't be used, or null. Same rules as the Finance app shows. */
export function pinProblem(pin: string): string | null {
  if (!/^(\d{4}|\d{6})$/.test(pin)) return "Use 4 or 6 digits";
  if (/^(\d)\1+$/.test(pin)) return "Don't use the same digit throughout";
  if ("0123456789".includes(pin) || "9876543210".includes(pin)) return "Avoid counting up or down (like 1234)";
  if (pin.length === 6 && pin.slice(0, 3) === pin.slice(3)) return "Avoid repeating patterns (like 123123)";
  return null;
}

async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pin, salt, 32);
  return getFieldEncryptor().encrypt(`${salt.toString("base64")}.${hash.toString("base64")}`, HASH_CONTEXT);
}

async function pinMatches(pin: string, stored: string): Promise<boolean> {
  const [salt, hash] = (await getFieldEncryptor().decrypt(stored, HASH_CONTEXT)).split(".");
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(pin, Buffer.from(salt, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

async function row(constituentId: string) {
  const [r] = await dbClient.db.select().from(ApprovalPins).where(eq(ApprovalPins.constituentId, constituentId));
  return r ?? null;
}

export async function pinStatus(constituentId: string, now = new Date()): Promise<PinStatus> {
  const r = await row(constituentId);
  if (!r) return { set: false, length: null, setAt: null, lockedUntil: null, attemptsLeft: PIN_MAX_ATTEMPTS };
  const locked = r.lockedUntil && r.lockedUntil > now ? r.lockedUntil : null;
  return {
    set: true,
    length: r.length as 4 | 6,
    setAt: r.setAt,
    lockedUntil: locked,
    attemptsLeft: locked ? 0 : Math.max(0, PIN_MAX_ATTEMPTS - r.failedAttempts),
  };
}

/** First PIN. The caller has just confirmed it's them with the authenticator. */
export async function createPin(constituentId: string, pin: string, request?: RequestContext): Promise<PinStatus> {
  const problem = pinProblem(pin);
  if (problem) throw new ApiError(problem, 422, "PIN_WEAK");
  if (await row(constituentId)) throw new ApiError("You already have an approval PIN. Change or reset it instead.", 409, "PIN_EXISTS");
  const pinHashEnc = await hashPin(pin);
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(ApprovalPins).values({ constituentId, pinHashEnc, length: pin.length });
    await recordAuditEvent(tx, { actor: actorOf(constituentId), module: "core", action: "pin.created", resource: { type: "approval_pin", id: constituentId }, request });
  });
  return pinStatus(constituentId);
}

/** Forgotten or locked: the caller has just confirmed it's them with the authenticator. */
export async function resetPin(constituentId: string, pin: string, request?: RequestContext): Promise<PinStatus> {
  const problem = pinProblem(pin);
  if (problem) throw new ApiError(problem, 422, "PIN_WEAK");
  const pinHashEnc = await hashPin(pin);
  await dbClient.db.transaction(async (tx) => {
    await tx
      .insert(ApprovalPins)
      .values({ constituentId, pinHashEnc, length: pin.length })
      .onConflictDoUpdate({ target: ApprovalPins.constituentId, set: { pinHashEnc, length: pin.length, setAt: new Date(), failedAttempts: 0, lockedUntil: null } });
    await recordAuditEvent(tx, { actor: actorOf(constituentId), module: "core", action: "pin.reset", resource: { type: "approval_pin", id: constituentId }, request });
  });
  return pinStatus(constituentId);
}

/**
 * Checks a PIN, counting wrong tries. Throws PIN_NOT_SET, PIN_LOCKED or
 * PIN_WRONG (with how many tries are left).
 */
async function checkPin(constituentId: string, pin: string, request?: RequestContext, now = new Date()): Promise<void> {
  const r = await row(constituentId);
  if (!r) throw new ApiError("Create your approval PIN first.", 409, "PIN_NOT_SET");
  if (r.lockedUntil && r.lockedUntil > now) {
    throw new ApiError("Your PIN is locked after too many wrong tries. Reset it with your authenticator app.", 423, "PIN_LOCKED");
  }
  if (/^\d{4,6}$/.test(pin) && (await pinMatches(pin, r.pinHashEnc))) {
    if (r.failedAttempts > 0 || r.lockedUntil) {
      await dbClient.db.update(ApprovalPins).set({ failedAttempts: 0, lockedUntil: null }).where(eq(ApprovalPins.constituentId, constituentId));
    }
    return;
  }
  // A lock that has run out starts a fresh count.
  const failed = (r.lockedUntil ? 0 : r.failedAttempts) + 1;
  if (failed >= PIN_MAX_ATTEMPTS) {
    await dbClient.db.transaction(async (tx) => {
      await tx.update(ApprovalPins).set({ failedAttempts: failed, lockedUntil: new Date(now.getTime() + PIN_LOCK_MS) }).where(eq(ApprovalPins.constituentId, constituentId));
      await recordAuditEvent(tx, { actor: actorOf(constituentId), module: "core", action: "pin.locked", resource: { type: "approval_pin", id: constituentId }, request });
    });
    throw new ApiError("Too many wrong tries. Your PIN is locked for 15 minutes, or reset it with your authenticator app.", 423, "PIN_LOCKED");
  }
  await dbClient.db.update(ApprovalPins).set({ failedAttempts: failed, lockedUntil: null }).where(eq(ApprovalPins.constituentId, constituentId));
  const left = PIN_MAX_ATTEMPTS - failed;
  throw new ApiError(`Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left.`, 401, "PIN_WRONG");
}

export async function changePin(constituentId: string, current: string, next: string, request?: RequestContext): Promise<PinStatus> {
  await checkPin(constituentId, current, request);
  const problem = pinProblem(next);
  if (problem) throw new ApiError(problem, 422, "PIN_WEAK");
  if (current === next) throw new ApiError("Choose a PIN different from your current one", 422, "PIN_WEAK");
  const pinHashEnc = await hashPin(next);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(ApprovalPins).set({ pinHashEnc, length: next.length, setAt: new Date(), failedAttempts: 0, lockedUntil: null }).where(eq(ApprovalPins.constituentId, constituentId));
    await recordAuditEvent(tx, { actor: actorOf(constituentId), module: "core", action: "pin.changed", resource: { type: "approval_pin", id: constituentId }, request });
  });
  return pinStatus(constituentId);
}

/** The PIN, entered to confirm an action: marks this session for that one action. */
export async function enterPin(constituentId: string, sessionId: string, pin: string, request?: RequestContext): Promise<void> {
  await checkPin(constituentId, pin, request);
  await markApprovalPinEntered(dbClient.db, sessionId);
}
