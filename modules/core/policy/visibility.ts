/**
 * Whose role requests and grants a caller may see. Shared by the role admin
 * routes and by notifications (which show role requests waiting for review).
 */
import type { Request } from "express";
import { ApiError } from "@/shared/types";
import { getAuthState } from "../identity/sessions";
import { CorePermissions } from "./corePolicies";
import { evaluate } from "./engine";
import { getRequestSubject } from "./middleware";
import { listRoles } from "./registry";
import { requestableModules } from "./roleRequests";

/** Every module that has roles, except core (whose roles are granted directly). */
export const appModules = () => [...new Set(listRoles().map((r) => r.module))].filter((m) => m !== "core");

const DENIED: Record<string, string> = {
  MFA_REQUIRED: "This needs two-step sign-in. Verify with your authenticator app to continue.",
  STEP_UP_REQUIRED: "For your security, confirm it's you with your authenticator app to continue.",
};

export type RoleVisibility = { all: true } | { all: false; modules: string[] };

/**
 * Whose roles the caller may see: everything (core.roles.read), or only the
 * apps they may ask changes for (`<module>.roles.request`). Session assurance
 * is enforced exactly as requirePermission does.
 */
export async function roleVisibility(req: Request): Promise<RoleVisibility> {
  const subject = await getRequestSubject(req);
  const auth = getAuthState(req);
  const reasons: string[] = [];
  const read = evaluate(subject, CorePermissions.ROLES_READ, { auth });
  if (read.allowed) return { all: true };
  if (read.reason) reasons.push(read.reason);
  const modules: string[] = [];
  for (const m of requestableModules(subject, appModules())) {
    const d = evaluate(subject, `${m}.roles.request`, { auth });
    if (d.allowed) modules.push(m);
    else if (d.reason) reasons.push(d.reason);
  }
  if (modules.length > 0) return { all: false, modules };
  const assurance = reasons.find((r) => r in DENIED);
  if (assurance) throw new ApiError(DENIED[assurance], 403, assurance);
  throw new ApiError("You don't have permission to see roles", 403, "NO_GRANT");
}
