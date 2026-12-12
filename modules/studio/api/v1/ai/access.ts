/** Who may use the AI parts of Studio (checked on every route, on the server). */
import type { Request } from "express";
import { ApiError } from "@/shared/types";
import { checkPermission } from "@/modules/core/public";
import { StudioPermissions as P } from "../../../policies";

/** Anyone who holds a Studio role (including read-only oversight). */
export const STUDIO_PEOPLE = [P.LIBRARY_READ, P.UPLOAD, P.EDIT, P.APPROVE, P.PUBLISH, P.CONSENT_EDIT, P.AUDIT_READ];
/** People who do media work (the assistant spends AI budget, so read-only oversight roles don't use it). */
export const MEDIA_WORKERS = [P.UPLOAD, P.EDIT, P.APPROVE, P.PUBLISH, P.CONSENT_EDIT];

export async function holdsAny(req: Request, perms: string[]): Promise<{ ok: boolean; reason: string }> {
  let reason = "NO_GRANT";
  for (const p of perms) {
    const d = await checkPermission(req, p);
    if (d.allowed) return { ok: true, reason: "" };
    if (d.reason && d.reason !== "NO_GRANT") reason = d.reason;
  }
  return { ok: false, reason };
}

export async function needAny(req: Request, perms: string[]): Promise<void> {
  const r = await holdsAny(req, perms);
  if (r.ok) return;
  if (r.reason === "MFA_REQUIRED") throw new ApiError("Sign in with two-step verification to use YPF Studio.", 403, "MFA_REQUIRED");
  throw new ApiError("You don't have permission to do this.", 403, r.reason);
}

/** Read-only oversight can read usage and prices but never spends budget: refuses someone who holds oversight and no media-work permission. */
export async function refuseReadOnlyOversight(req: Request): Promise<void> {
  if ((await holdsAny(req, [P.OVERSIGHT_READ])).ok && !(await holdsAny(req, MEDIA_WORKERS)).ok) {
    throw new ApiError("Read-only access: the assistant spends the AI budget, so it isn't open to oversight.", 403, "OVERSIGHT_READ_ONLY");
  }
}
