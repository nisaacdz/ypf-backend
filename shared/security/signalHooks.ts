/**
 * The seam between the sign-in and webhook code and YPF Pulse's detection, so those files never import Pulse.
 *
 * - `emitSecuritySignal` tells whoever is listening (Pulse) that something security-relevant happened
 *   (a failed sign-in, a bad webhook signature). Listeners must not throw; a failure never affects the request.
 * - `registerSignInGuard` lets Pulse pause sign-in for one account (an automatic 15-minute throttle, or a
 *   disabled account). With no guard registered everything is allowed.
 */
import { ApiError } from "@/shared/types";

export interface SecuritySignal {
  kind: string;
  ip?: string | null;
  /** The constituent, when known. */
  accountId?: string | null;
  /** What was typed or targeted (an email, a path). Listeners must mask it before keeping it. */
  identifier?: string | null;
  userAgent?: string | null;
  data?: Record<string, unknown>;
}
type Listener = (signal: SecuritySignal) => void;
const listeners = new Set<Listener>();

export const onSecuritySignal = (fn: Listener): (() => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export function emitSecuritySignal(signal: SecuritySignal): void {
  for (const fn of listeners) {
    try {
      fn(signal);
    } catch {
      /* a listener failing must never break sign-in */
    }
  }
}

type GuardResult = { blocked: boolean; retryAfterSeconds?: number; why?: "throttle" | "disabled" };
let guard: ((identifier: string) => GuardResult) | null = null;
export const registerSignInGuard = (fn: (identifier: string) => GuardResult): void => void (guard = fn);

/** Throws the plain 429/403 the sign-in routes return when an account is paused. */
export function assertSignInAllowed(identifier: string | undefined | null): void {
  if (!guard || !identifier) return;
  const r = guard(identifier);
  if (!r.blocked) return;
  if (r.why === "disabled") throw new ApiError("This account has been disabled. Contact the YPF technical team.", 403, "ACCOUNT_DISABLED");
  const mins = r.retryAfterSeconds ? Math.max(1, Math.ceil(r.retryAfterSeconds / 60)) : 15;
  throw new ApiError(`Sign-in for this account is paused for a few minutes after repeated failed attempts. Try again in about ${mins} minute${mins === 1 ? "" : "s"}.`, 429, "SIGNIN_PAUSED");
}
