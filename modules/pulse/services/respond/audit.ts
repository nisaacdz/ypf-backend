/** Pulse's audit trail, newest first, in the shape the audit screen shows. Rows come from the core audit log (module "pulse"). */
import { moduleAuditEvents, verifyAuditChain } from "@/modules/core/public";
import { namesOf } from "./access";

export async function pulseAudit(limit = 500) {
  const rows = await moduleAuditEvents("pulse", limit);
  const [names, chain] = await Promise.all([namesOf(rows.map((r) => r.actorId)), verifyAuditChain()]);
  return {
    intact: chain.ok,
    names,
    events: rows.map((e) => {
      const meta = (e.metadata ?? {}) as { target?: string; detail?: string | null };
      return {
        id: e.id,
        at: e.occurredAt.toISOString(),
        actor: e.actorId ?? "system",
        action: e.action.startsWith("pulse.") ? e.action : `pulse.${e.action}`,
        target: meta.target ?? e.resourceType ?? "",
        detail: meta.detail ?? null,
        reason: e.reason,
        hash: e.hash ?? "",
      };
    }),
  };
}
