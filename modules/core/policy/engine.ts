/**
 * Pure policy evaluation. No I/O here, so every decision can be unit-tested.
 *
 * A subject holds grants (role @ scope + attributes). A permission is allowed
 * when at least one active grant:
 *   1. has a role that includes the permission,
 *   2. covers the requested scope (a global grant covers everything), and
 *   3. passes every ABAC rule on the permission.
 */
import { getPermission, getRole, requiredAal, stepUpSeconds, type ScopeType } from "./registry";
import { stepUpDenial, type SessionAuthState } from "../identity/assurance";

export interface Scope {
  type: ScopeType;
  id?: string | null;
}

export interface Grant {
  assignmentId?: string;
  role: string;
  scope: Scope;
  attributes: Record<string, unknown>;
  validFrom: Date;
  validUntil: Date | null;
}

export interface Subject {
  constituentId: string;
  grants: Grant[];
}

export interface PolicyContext {
  /** The scope the action targets. Omit for global actions (needs a global grant). */
  scope?: Scope;
  /** Facts about the resource used by rules, e.g. createdBy, priorActors. */
  resource?: { createdBy?: string | null; [k: string]: unknown };
  /** Money involved, as a decimal string, for limit rules. */
  amount?: { value: string; currency: string };
  /**
   * Session assurance of the caller. When present (always, via
   * requirePermission), MFA level and step-up freshness are enforced. Service
   * code evaluating on behalf of an already-authorised request may omit it.
   */
  auth?: SessionAuthState;
  now?: Date;
}

export interface Decision {
  allowed: boolean;
  /** Denial code when not allowed: NO_GRANT, UNKNOWN_PERMISSION, or a rule code. */
  reason: string | null;
  grant?: Grant;
}

export function isActive(grant: Grant, now: Date): boolean {
  return grant.validFrom.getTime() <= now.getTime() &&
    (grant.validUntil === null || grant.validUntil.getTime() > now.getTime());
}

export function scopeCovers(grantScope: Scope, target: Scope | undefined): boolean {
  if (grantScope.type === "global") return true;
  if (!target) return false;
  return grantScope.type === target.type && !!grantScope.id && grantScope.id === target.id;
}

export function evaluate(subject: Subject, permission: string, ctx: PolicyContext = {}): Decision {
  const def = getPermission(permission);
  if (!def) return { allowed: false, reason: "UNKNOWN_PERMISSION" };

  const now = ctx.now ?? new Date();
  let firstRuleDenial: string | null = null;

  for (const grant of subject.grants) {
    if (!isActive(grant, now)) continue;
    const role = getRole(grant.role);
    if (!role || !role.permissions.includes(permission)) continue;
    if (!scopeCovers(grant.scope, ctx.scope)) continue;

    const denial = (def.rules ?? [])
      .map((rule) => rule({ subject, grant, ctx }))
      .find((r) => r !== null);
    if (!denial) {
      if (ctx.auth) {
        if (ctx.auth.aal < requiredAal(def)) return { allowed: false, reason: "MFA_REQUIRED", grant };
        const window = stepUpSeconds(def);
        // The approval PIN for apps that use it (Finance), else the authenticator.
        const needs = window === null ? null : stepUpDenial(ctx.auth, permission, window, now);
        if (needs) return { allowed: false, reason: needs, grant };
      }
      return { allowed: true, reason: null, grant };
    }
    firstRuleDenial ??= denial;
  }

  return { allowed: false, reason: firstRuleDenial ?? "NO_GRANT" };
}

/**
 * Every scope where the subject holds `permission`, for list filtering and
 * the Postgres RLS context. A global grant returns [{ type: "global" }].
 */
export function scopesFor(subject: Subject, permission: string, now = new Date()): Scope[] {
  const out: Scope[] = [];
  const seen = new Set<string>();
  for (const grant of subject.grants) {
    if (!isActive(grant, now)) continue;
    const role = getRole(grant.role);
    if (!role || !role.permissions.includes(permission)) continue;
    if (grant.scope.type === "global") return [{ type: "global" }];
    const k = `${grant.scope.type}:${grant.scope.id}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(grant.scope);
    }
  }
  return out;
}
