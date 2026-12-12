/** Audit trail for the library (module "studio"). Never put a child's name, a guardian's name or contact details in `metadata`. */
import { recordAuditEvent, systemActor, type Actor, type DbOrTx, type RequestContext } from "@/modules/core/public";

export interface AuditCtx {
  actor: Actor;
  request?: RequestContext;
}

export const publicCtx = (name: string, request?: RequestContext): AuditCtx => ({ actor: systemActor(name), request });

export function auditLib(db: DbOrTx, ctx: AuditCtx, action: string, resource: { type: string; id: string }, metadata?: Record<string, unknown>, reason?: string) {
  return recordAuditEvent(db, { actor: ctx.actor, module: "studio", action, resource, metadata, reason, request: ctx.request });
}
