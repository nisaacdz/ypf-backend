/**
 * Authentication assurance (AAL), computed from a session. Pure, no I/O.
 *
 * AAL1: password (or OTP) only.
 * AAL2: plus MFA verified in this session, while the session stays active.
 *       It drops back to AAL1 after 30 minutes idle or 12 hours since the MFA
 *       check (finance/HR session rules in the security doc).
 */
export type Aal = 1 | 2;

export const AAL2_IDLE_TIMEOUT_MS = 30 * 60_000;
export const AAL2_MAX_AGE_MS = 12 * 3600_000;
export const DEFAULT_STEP_UP_SECONDS = 300;

export interface SessionAuthState {
  sessionId: string | null;
  aal: Aal;
  mfaVerifiedAt: Date | null;
  /**
   * When the approval PIN was last entered in this session (null: not since
   * it was last used). Left out for internal callers that aren't a request
   * (jobs, tests), which fall back to the authenticator step-up.
   */
  approvalPinAt?: Date | null;
  /** Set when this request relied on the PIN, so it's used up once the request succeeds. */
  approvalUsed?: boolean;
}

export const ANONYMOUS_AUTH: SessionAuthState = { sessionId: null, aal: 1, mfaVerifiedAt: null };

export function computeAal(
  session: { mfaVerifiedAt: Date | null; lastSeenAt: Date },
  now: Date = new Date(),
): Aal {
  if (!session.mfaVerifiedAt) return 1;
  const t = now.getTime();
  if (t - session.lastSeenAt.getTime() > AAL2_IDLE_TIMEOUT_MS) return 1;
  if (t - session.mfaVerifiedAt.getTime() > AAL2_MAX_AGE_MS) return 1;
  return 2;
}

/** True when MFA was verified within `seconds` (a fresh step-up). */
export function hasFreshStepUp(
  auth: SessionAuthState,
  seconds = DEFAULT_STEP_UP_SECONDS,
  now: Date = new Date(),
): boolean {
  if (auth.aal < 2 || !auth.mfaVerifiedAt) return false;
  return now.getTime() - auth.mfaVerifiedAt.getTime() <= seconds * 1000;
}

// ─── Approval PIN ───────────────────────────────────────────────────────────
// Apps whose approvals and money movements are confirmed with the person's
// own approval PIN (like a mobile-money PIN) instead of the authenticator.

/** How long an entered PIN stays good for the one action it was entered for. */
export const APPROVAL_PIN_SECONDS = 120;

const pinModules = new Set<string>();

/** Called by an app's policy registration (e.g. Finance). */
export function requireApprovalPin(module: string): void {
  pinModules.add(module);
}

/** True when this permission's (or module's) step-up is the approval PIN. */
export function usesApprovalPin(permissionOrModule: string): boolean {
  return pinModules.has(permissionOrModule.split(".")[0]);
}

/**
 * True when the approval PIN was entered for this action. Marks the request
 * as having used it (the PIN covers one action; the auth middleware clears
 * it once the request succeeds). Internal callers without session state fall
 * back to the authenticator step-up.
 */
export function hasFreshApproval(auth: SessionAuthState, now: Date = new Date()): boolean {
  if (auth.approvalPinAt === undefined) return hasFreshStepUp(auth, DEFAULT_STEP_UP_SECONDS, now);
  if (auth.aal < 2 || !auth.approvalPinAt) return false;
  const fresh = now.getTime() - auth.approvalPinAt.getTime() <= APPROVAL_PIN_SECONDS * 1000;
  if (fresh) auth.approvalUsed = true;
  return fresh;
}

/** The step-up a permission needs, checked: the PIN for PIN apps, else the authenticator. */
export function stepUpDenial(
  auth: SessionAuthState,
  permission: string,
  seconds: number,
  now: Date = new Date(),
): "PIN_REQUIRED" | "STEP_UP_REQUIRED" | null {
  if (usesApprovalPin(permission)) return hasFreshApproval(auth, now) ? null : "PIN_REQUIRED";
  return hasFreshStepUp(auth, seconds, now) ? null : "STEP_UP_REQUIRED";
}
