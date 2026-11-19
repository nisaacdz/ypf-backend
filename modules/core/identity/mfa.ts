/**
 * TOTP multi-factor authentication with one-time recovery codes.
 *
 * - Secrets are envelope-encrypted (core field encryption) and shown to the
 *   user exactly once, at enrolment.
 * - A used TOTP step can't be replayed (last_used_step).
 * - 5 failed attempts lock MFA for 15 minutes per person, across all sessions.
 * - Every change (enrol, confirm, disable, reset, recovery-code use) is
 *   audited, and the person gets an email about it.
 */
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { sendEmail } from "@/shared/utils/email";
import schema from "@/db/schema";
import { MfaAttemptState, MfaFactors, MfaRecoveryCodes } from "../db/schema";
import type { Tx } from "../db/types";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { getFieldEncryptor } from "../crypto";
import {
  generateRecoveryCode,
  generateTotpSecret,
  normaliseRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "./totp";
import { invalidateSessionCache, markMfaVerified, revokeAllSessions, type SessionRow } from "./sessions";

const SECRET_CONTEXT = "core.mfa_factors.secret";
const RECOVERY_CONTEXT = "core.mfa_recovery_codes.code";
export const RECOVERY_CODE_COUNT = 10;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MS = 15 * 60_000;
const MAX_FACTORS = 5;

function userActor(constituentId: string): Actor {
  return { type: "USER", constituentId };
}

async function notify(constituentId: string, subject: string, body: string) {
  try {
    const [c] = await dbClient.db
      .select({ email: schema.Constituents.email, firstName: schema.Constituents.firstName })
      .from(schema.Constituents)
      .where(eq(schema.Constituents.id, constituentId));
    if (!c?.email) return;
    await sendEmail(
      c.email,
      subject,
      `<p>Hi ${c.firstName ?? "there"},</p><p>${body}</p>` +
        `<p>If this wasn't you, reset your password straight away and contact the YPF security team.</p>`,
    );
  } catch (err) {
    logger.warn({ err, constituentId }, "Failed to send MFA security notification");
  }
}

function hashRecoveryCode(code: string): string {
  return getFieldEncryptor().blindIndex(normaliseRecoveryCode(code), RECOVERY_CONTEXT, (v) => v);
}

async function issueRecoveryCodes(tx: Tx, constituentId: string): Promise<string[]> {
  await tx.delete(MfaRecoveryCodes).where(eq(MfaRecoveryCodes.constituentId, constituentId));
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
  await tx
    .insert(MfaRecoveryCodes)
    .values(codes.map((code) => ({ constituentId, codeHash: hashRecoveryCode(code) })));
  return codes;
}

// ─── Status ─────────────────────────────────────────────────────────────────

export interface MfaStatus {
  enrolled: boolean;
  factors: { id: string; type: string; label: string; confirmedAt: Date | null; lastUsedAt: Date | null }[];
  recoveryCodesRemaining: number;
  lockedUntil: Date | null;
}

export async function getMfaStatus(constituentId: string): Promise<MfaStatus> {
  const db = dbClient.db;
  const factors = await db
    .select({
      id: MfaFactors.id,
      type: MfaFactors.type,
      label: MfaFactors.label,
      confirmedAt: MfaFactors.confirmedAt,
      lastUsedAt: MfaFactors.lastUsedAt,
    })
    .from(MfaFactors)
    .where(and(eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.disabledAt)));
  const [codes] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(MfaRecoveryCodes)
    .where(and(eq(MfaRecoveryCodes.constituentId, constituentId), isNull(MfaRecoveryCodes.usedAt)));
  const [state] = await db
    .select()
    .from(MfaAttemptState)
    .where(eq(MfaAttemptState.constituentId, constituentId));
  const locked = state?.lockedUntil && state.lockedUntil.getTime() > Date.now() ? state.lockedUntil : null;
  return {
    enrolled: factors.some((f) => f.confirmedAt !== null),
    factors,
    recoveryCodesRemaining: codes?.n ?? 0,
    lockedUntil: locked,
  };
}

// ─── Enrolment ──────────────────────────────────────────────────────────────

/**
 * Starts TOTP enrolment: stores an unconfirmed factor and returns the secret
 * (show it as a QR code of `otpauthUri`). Adding a second factor when one is
 * already confirmed requires a fresh step-up. The route enforces that.
 */
export async function startTotpEnrolment(
  constituentId: string,
  accountName: string,
  label: string,
  request?: RequestContext,
): Promise<{ factorId: string; secret: string; otpauthUri: string }> {
  const secret = generateTotpSecret();
  const secretEnc = await getFieldEncryptor().encrypt(secret, SECRET_CONTEXT);

  const factorId = await dbClient.db.transaction(async (tx) => {
    // Drop stale unconfirmed attempts so the list stays clean.
    await tx
      .delete(MfaFactors)
      .where(and(eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.confirmedAt)));
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(MfaFactors)
      .where(and(eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.disabledAt)));
    if (n >= MAX_FACTORS) throw new ApiError(`You can have at most ${MAX_FACTORS} authenticators`, 400);

    const [row] = await tx
      .insert(MfaFactors)
      .values({ constituentId, type: "TOTP", label, secretEnc })
      .returning({ id: MfaFactors.id });
    await recordAuditEvent(tx, {
      actor: userActor(constituentId),
      module: "core",
      action: "mfa.enrolment_started",
      resource: { type: "mfa_factor", id: row.id },
      metadata: { label },
      request,
    });
    return row.id;
  });

  return { factorId, secret, otpauthUri: otpauthUri({ secret, accountName }) };
}

/**
 * Confirms enrolment with a first code from the app. Marks the current
 * session MFA-verified. On the first factor, issues recovery codes, which are
 * returned once and never shown again.
 */
export async function confirmTotpEnrolment(
  constituentId: string,
  factorId: string,
  code: string,
  session: SessionRow | null,
  request?: RequestContext,
): Promise<{ recoveryCodes: string[] | null }> {
  await assertNotLocked(constituentId);

  const [factor] = await dbClient.db
    .select()
    .from(MfaFactors)
    .where(
      and(
        eq(MfaFactors.id, factorId),
        eq(MfaFactors.constituentId, constituentId),
        isNull(MfaFactors.disabledAt),
        isNull(MfaFactors.confirmedAt),
      ),
    );
  if (!factor) throw new ApiError("Enrolment not found or already confirmed", 404);

  const secret = await getFieldEncryptor().decrypt(factor.secretEnc, SECRET_CONTEXT);
  const step = verifyTotp(secret, code);
  if (step === null) {
    await recordFailure(constituentId, request);
    throw new ApiError("That code is not correct. Check your authenticator app and try again.", 400);
  }

  const result = await dbClient.db.transaction(async (tx) => {
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(MfaFactors)
      .where(
        and(eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.disabledAt), isNotNull(MfaFactors.confirmedAt)),
      );
    const now = new Date();
    await tx
      .update(MfaFactors)
      .set({ confirmedAt: now, lastUsedAt: now, lastUsedStep: step })
      .where(eq(MfaFactors.id, factorId));
    const recoveryCodes = n === 0 ? await issueRecoveryCodes(tx, constituentId) : null;
    await resetFailures(tx, constituentId);
    if (session) await markMfaVerified(tx, session.id, "TOTP");
    await recordAuditEvent(tx, {
      actor: userActor(constituentId),
      module: "core",
      action: "mfa.factor_confirmed",
      resource: { type: "mfa_factor", id: factorId },
      metadata: { firstFactor: n === 0 },
      request,
    });
    return { recoveryCodes };
  });
  if (session) invalidateSessionCache(session.id);

  void notify(constituentId, "A new authenticator was added to your YPF account",
    `An authenticator app ("${factor.label}") was just added to your account for two-step sign-in.`);
  return result;
}

// ─── Verification (login second step and step-up) ───────────────────────────

async function assertNotLocked(constituentId: string) {
  const [state] = await dbClient.db
    .select()
    .from(MfaAttemptState)
    .where(eq(MfaAttemptState.constituentId, constituentId));
  if (state?.lockedUntil && state.lockedUntil.getTime() > Date.now()) {
    const minutes = Math.ceil((state.lockedUntil.getTime() - Date.now()) / 60_000);
    throw new ApiError(`Too many incorrect codes. Try again in ${minutes} minute(s).`, 429);
  }
}

async function recordFailure(constituentId: string, request?: RequestContext) {
  await dbClient.db.transaction(async (tx) => {
    const [state] = await tx
      .insert(MfaAttemptState)
      .values({ constituentId, failedAttempts: 1, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: MfaAttemptState.constituentId,
        set: {
          // A lock that has expired starts a fresh count.
          failedAttempts: sql`CASE WHEN ${MfaAttemptState.lockedUntil} IS NOT NULL AND ${MfaAttemptState.lockedUntil} <= now() THEN 1 ELSE ${MfaAttemptState.failedAttempts} + 1 END`,
          lockedUntil: sql`CASE WHEN ${MfaAttemptState.lockedUntil} IS NOT NULL AND ${MfaAttemptState.lockedUntil} <= now() THEN NULL ELSE ${MfaAttemptState.lockedUntil} END`,
          updatedAt: new Date(),
        },
      })
      .returning();
    const lock = state.failedAttempts >= MAX_FAILED_ATTEMPTS;
    if (lock) {
      await tx
        .update(MfaAttemptState)
        .set({ lockedUntil: new Date(Date.now() + LOCKOUT_MS) })
        .where(eq(MfaAttemptState.constituentId, constituentId));
    }
    await recordAuditEvent(tx, {
      actor: userActor(constituentId),
      module: "core",
      action: lock ? "mfa.locked" : "mfa.verification_failed",
      resource: { type: "constituent", id: constituentId },
      metadata: { failedAttempts: state.failedAttempts },
      request,
    });
  });
}

async function resetFailures(tx: Tx, constituentId: string) {
  await tx
    .update(MfaAttemptState)
    .set({ failedAttempts: 0, lockedUntil: null, updatedAt: new Date() })
    .where(eq(MfaAttemptState.constituentId, constituentId));
}

/**
 * Verifies a TOTP or recovery code and raises the session to AAL2 (and
 * refreshes step-up). Recovery codes are single-use.
 */
export async function verifyMfa(
  constituentId: string,
  code: string,
  session: SessionRow,
  request?: RequestContext,
): Promise<{ method: "TOTP" | "RECOVERY_CODE"; recoveryCodesRemaining?: number }> {
  if (session.constituentId !== constituentId) throw new ApiError("Session mismatch", 401);
  await assertNotLocked(constituentId);

  const factors = await dbClient.db
    .select()
    .from(MfaFactors)
    .where(
      and(eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.disabledAt), isNotNull(MfaFactors.confirmedAt)),
    );
  if (factors.length === 0) throw new ApiError("Two-step sign-in is not set up for this account", 400);

  const trimmed = code.trim();

  // TOTP path
  if (/^\d{6}$/.test(trimmed.replace(/\s+/g, ""))) {
    const encryptor = getFieldEncryptor();
    for (const f of factors) {
      const secret = await encryptor.decrypt(f.secretEnc, SECRET_CONTEXT);
      const step = verifyTotp(secret, trimmed, { afterStep: f.lastUsedStep });
      if (step === null) continue;

      const ok = await dbClient.db.transaction(async (tx) => {
        // Compare-and-set on last_used_step defeats a concurrent replay.
        const updated = await tx
          .update(MfaFactors)
          .set({ lastUsedStep: step, lastUsedAt: new Date() })
          .where(
            and(
              eq(MfaFactors.id, f.id),
              sql`(${MfaFactors.lastUsedStep} IS NULL OR ${MfaFactors.lastUsedStep} < ${step})`,
            ),
          )
          .returning({ id: MfaFactors.id });
        if (updated.length === 0) return false;
        await resetFailures(tx, constituentId);
        await markMfaVerified(tx, session.id, "TOTP");
        await recordAuditEvent(tx, {
          actor: userActor(constituentId),
          module: "core",
          action: "mfa.verified",
          resource: { type: "session", id: session.id },
          metadata: { method: "TOTP", factorId: f.id },
          request,
        });
        return true;
      });
      if (ok) {
        invalidateSessionCache(session.id);
        return { method: "TOTP" };
      }
    }
    await recordFailure(constituentId, request);
    throw new ApiError("That code is not correct (or was already used).", 400);
  }

  // Recovery-code path
  const hash = hashRecoveryCode(trimmed);
  const remaining = await dbClient.db.transaction(async (tx) => {
    const used = await tx
      .update(MfaRecoveryCodes)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(MfaRecoveryCodes.constituentId, constituentId),
          eq(MfaRecoveryCodes.codeHash, hash),
          isNull(MfaRecoveryCodes.usedAt),
        ),
      )
      .returning({ id: MfaRecoveryCodes.id });
    if (used.length === 0) return null;
    await resetFailures(tx, constituentId);
    await markMfaVerified(tx, session.id, "RECOVERY_CODE");
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(MfaRecoveryCodes)
      .where(and(eq(MfaRecoveryCodes.constituentId, constituentId), isNull(MfaRecoveryCodes.usedAt)));
    await recordAuditEvent(tx, {
      actor: userActor(constituentId),
      module: "core",
      action: "mfa.recovery_code_used",
      resource: { type: "session", id: session.id },
      metadata: { remaining: n },
      request,
    });
    return n;
  });

  invalidateSessionCache(session.id);
  if (remaining === null) {
    await recordFailure(constituentId, request);
    throw new ApiError("That code is not correct (or was already used).", 400);
  }
  void notify(constituentId, "A recovery code was used on your YPF account",
    `A one-time recovery code was just used to sign in. You have ${remaining} left.`);
  return { method: "RECOVERY_CODE", recoveryCodesRemaining: remaining };
}

// ─── Management ─────────────────────────────────────────────────────────────

/** Replaces all recovery codes (route requires step-up). */
export async function regenerateRecoveryCodes(
  constituentId: string,
  request?: RequestContext,
): Promise<string[]> {
  const status = await getMfaStatus(constituentId);
  if (!status.enrolled) throw new ApiError("Set up an authenticator first", 400);
  const codes = await dbClient.db.transaction(async (tx) => {
    const c = await issueRecoveryCodes(tx, constituentId);
    await recordAuditEvent(tx, {
      actor: userActor(constituentId),
      module: "core",
      action: "mfa.recovery_codes_regenerated",
      resource: { type: "constituent", id: constituentId },
      request,
    });
    return c;
  });
  void notify(constituentId, "Your YPF recovery codes were replaced",
    "New recovery codes were generated for your account. The old ones no longer work.");
  return codes;
}

/** Removes one of your own authenticators (route requires step-up). */
export async function disableFactor(
  constituentId: string,
  factorId: string,
  request?: RequestContext,
): Promise<void> {
  const label = await dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .update(MfaFactors)
      .set({ disabledAt: new Date() })
      .where(and(eq(MfaFactors.id, factorId), eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.disabledAt)))
      .returning();
    if (!row) throw new ApiError("Authenticator not found", 404);
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(MfaFactors)
      .where(
        and(eq(MfaFactors.constituentId, constituentId), isNull(MfaFactors.disabledAt), isNotNull(MfaFactors.confirmedAt)),
      );
    if (n === 0) await tx.delete(MfaRecoveryCodes).where(eq(MfaRecoveryCodes.constituentId, constituentId));
    await recordAuditEvent(tx, {
      actor: userActor(constituentId),
      module: "core",
      action: "mfa.factor_disabled",
      resource: { type: "mfa_factor", id: factorId },
      metadata: { remainingFactors: n },
      request,
    });
    return row.label;
  });
  void notify(constituentId, "An authenticator was removed from your YPF account",
    `The authenticator "${label}" was removed from your account.`);
}

/**
 * Security-admin reset for a lost device: disables all factors, deletes
 * recovery codes, clears lockout and ends every session for that person.
 * The route requires core.mfa.reset with step-up; nobody can reset their own.
 */
export async function adminResetMfa(
  targetConstituentId: string,
  reason: string,
  actor: Actor,
  request?: RequestContext,
): Promise<void> {
  if (actor.type === "USER" && actor.constituentId === targetConstituentId) {
    throw new ApiError("You can't reset your own two-step sign-in", 403);
  }
  if (!reason.trim()) throw new ApiError("A reason is required", 400);
  await dbClient.db.transaction(async (tx) => {
    const disabled = await tx
      .update(MfaFactors)
      .set({ disabledAt: new Date() })
      .where(and(eq(MfaFactors.constituentId, targetConstituentId), isNull(MfaFactors.disabledAt)))
      .returning({ id: MfaFactors.id });
    await tx.delete(MfaRecoveryCodes).where(eq(MfaRecoveryCodes.constituentId, targetConstituentId));
    await resetFailures(tx, targetConstituentId);
    await revokeAllSessions(tx, targetConstituentId, "mfa reset by admin", actor, { request });
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "mfa.admin_reset",
      resource: { type: "constituent", id: targetConstituentId },
      reason,
      metadata: { factorsDisabled: disabled.length },
      request,
    });
  });
  void notify(targetConstituentId, "Two-step sign-in was reset on your YPF account",
    "A YPF security administrator reset two-step sign-in on your account and signed you out everywhere. Set up your authenticator again the next time you sign in.");
}
