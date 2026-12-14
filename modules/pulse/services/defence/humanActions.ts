/**
 * Bigger actions: always a person, always the PIN (the route demands it), never automatic.
 *  - revoke_sessions   ends every sign-in of one person, through core
 *  - disable_account   pauses password sign-in for the person until someone lifts it, and ends their sign-ins
 *  - payouts_freeze    uses Finance's own emergency freeze (Finance decides when it can be lifted)
 *  - maintenance       NOT CONNECTED: taking one app offline is the run area's maintenance switch
 * IP blocks by hand go through blocks.ts.
 */
import { eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { YPF_GHANA, getEntityByCode, payoutsFrozen, setPayoutsFrozen } from "@/modules/finance/public";
import type { Actor, RequestContext } from "@/modules/core/public";
import { auditPulse, userId } from "./common";
import { pauseSignIn, recordHumanAction, revokeEverySession, blockAddress, type ActionKind } from "./blocks";

/** A person picked in a dialog: their email, or their id. */
async function personOf(subject: string) {
  const v = subject.trim();
  const [p] = await dbClient.db
    .select({ id: schema.Constituents.id, email: schema.Constituents.email, first: schema.Constituents.firstName, last: schema.Constituents.lastName })
    .from(schema.Constituents)
    .where(sql`lower(${schema.Constituents.email}) = lower(${v}) OR ${schema.Constituents.id}::text = ${v}`);
  if (!p) throw new ApiError("Choose someone from the YPF directory.", 422);
  const [u] = await dbClient.db.select({ email: schema.Users.email }).from(schema.Users).where(eq(schema.Users.constituentId, p.id));
  return { id: p.id, email: (u?.email ?? p.email ?? "").toLowerCase(), name: `${p.first} ${p.last}`.trim() };
}

export async function takeHumanAction(actor: Actor, kind: ActionKind, subject: string, reason: string, hours: number, request?: RequestContext) {
  if (reason.trim().length < 5) throw new ApiError("Say why.", 422);
  if (kind === "ip_block") return blockAddress({ subject, hours, reason, mode: "human", actor, request });
  if (kind === "revoke_sessions" || kind === "disable_account") {
    const p = await personOf(subject);
    if (p.id === userId(actor)) throw new ApiError("You can't do this to your own account.", 403, "SOD_SELF");
    if (kind === "disable_account") {
      if (!p.email) throw new ApiError("They have no sign-in name to pause.", 409);
      const r = await pauseSignIn({ email: p.email, reason, mode: "human", kind: "disable_account", actor, request });
      const n = await revokeEverySession(p.id, actor, reason, request);
      return { ...r, sessions: n };
    }
    const n = await revokeEverySession(p.id, actor, reason, request);
    const row = await recordHumanAction({ kind, subject: p.email || p.name, reason, actor });
    await auditPulse(dbClient.db, actor, "action.revoke_sessions", { type: "action", id: row.id }, { metadata: { person: p.id, sessions: n }, reason: reason.trim(), request });
    return { ...row, sessions: n };
  }
  if (kind === "payouts_freeze") {
    if (subject.trim() !== "All payouts") throw new ApiError("Finance freezes all outgoing payments at once; choose \"All payouts\".", 422);
    const entity = await getEntityByCode(YPF_GHANA.code);
    if (await payoutsFrozen(entity.id)) throw new ApiError("Payouts are already frozen. Finance decides when they resume.", 409);
    await setPayoutsFrozen(entity.id, true, reason.trim(), actor);
    const row = await recordHumanAction({ kind, subject: "All payouts", reason, actor });
    await auditPulse(dbClient.db, actor, "action.payouts_freeze", { type: "action", id: row.id }, { reason: reason.trim(), request });
    return row;
  }
  if (kind === "maintenance") throw new ApiError("Putting one app into maintenance is not connected to Pulse yet: it needs the maintenance switch from the service-health area.", 501, "NOT_CONNECTED");
  throw new ApiError("That action can't be taken by hand here.", 422);
}
