/**
 * The Pulse policy: fix-by deadlines, the limits on automatic blocking, the allow-list and the kill switch.
 * One row, with every version kept. Changing it needs the lead and a fresh PIN (enforced by the routes).
 */
import { and, eq, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { Actor, RequestContext } from "@/modules/core/public";
import { PulseAllowlist, PulsePolicy, PulsePolicyVersions } from "../../db/schema/security";
import { auditPulse, iso, userId } from "./common";
import { canonical, parseNet } from "./cidr";
import { refreshEnforcement } from "./enforcement";

export interface PolicyView {
  sla: Record<"critical" | "high" | "medium" | "low", number>;
  killSwitch: boolean;
  killReason: string | null;
  killChangedAt: string | null;
  allowlist: { cidr: string; label: string }[];
  maxAccountLocks: number;
  maxBlockHours: number;
  maxAutoBlocksPerHour: number;
  version: number;
  changedBy: string | null;
  changedAt: string;
}

export interface PolicyPatch {
  sla?: PolicyView["sla"];
  maxAccountLocks?: number;
  maxBlockHours?: number;
  maxAutoBlocksPerHour?: number;
  allowlist?: { cidr: string; label: string }[];
}

export async function getPolicy(): Promise<PolicyView> {
  const [p] = await dbClient.db.select().from(PulsePolicy).where(eq(PulsePolicy.id, 1));
  if (!p) throw new ApiError("The Pulse policy has not been set up.", 500);
  const list = await dbClient.db.select().from(PulseAllowlist).where(isNull(PulseAllowlist.removedAt)).orderBy(PulseAllowlist.addedAt);
  return {
    sla: p.sla as PolicyView["sla"],
    killSwitch: p.killSwitch,
    killReason: p.killReason,
    killChangedAt: iso(p.killChangedAt),
    allowlist: list.map((a) => ({ cidr: a.cidr, label: a.label })),
    maxAccountLocks: p.maxAccountLocks,
    maxBlockHours: p.maxBlockHours,
    maxAutoBlocksPerHour: p.maxAutoBlocksPerHour,
    version: p.version,
    changedBy: p.changedBy,
    changedAt: p.changedAt.toISOString(),
  };
}

/** Changes the policy as a new version, with the reason, and keeps the old one. */
export async function savePolicy(actor: Actor, patch: PolicyPatch, reason: string, request?: RequestContext): Promise<PolicyView> {
  if (reason.trim().length < 5) throw new ApiError("Say why the policy is changing.", 422);
  const before = await getPolicy();
  const wanted = patch.allowlist?.map((a) => {
    const net = parseNet(a.cidr);
    if (!net) throw new ApiError(`"${a.cidr}" is not a valid address or range.`, 422);
    return { cidr: canonical(net), label: a.label.trim() };
  });
  await dbClient.db.transaction(async (tx) => {
    const set: Partial<typeof PulsePolicy.$inferInsert> = { version: before.version + 1, changedBy: userId(actor), changedAt: new Date() };
    if (patch.sla) set.sla = patch.sla;
    if (patch.maxAccountLocks !== undefined) set.maxAccountLocks = patch.maxAccountLocks;
    if (patch.maxBlockHours !== undefined) set.maxBlockHours = patch.maxBlockHours;
    if (patch.maxAutoBlocksPerHour !== undefined) set.maxAutoBlocksPerHour = patch.maxAutoBlocksPerHour;
    await tx.update(PulsePolicy).set(set).where(eq(PulsePolicy.id, 1));
    if (wanted) {
      const have = new Map(before.allowlist.map((a) => [a.cidr, a.label]));
      const keep = new Set(wanted.map((w) => w.cidr));
      for (const w of wanted) if (!have.has(w.cidr)) await tx.insert(PulseAllowlist).values({ cidr: w.cidr, label: w.label, addedBy: userId(actor) });
      for (const [cidr] of have) if (!keep.has(cidr)) await tx.update(PulseAllowlist).set({ removedAt: new Date(), removedBy: userId(actor) }).where(and(eq(PulseAllowlist.cidr, cidr), isNull(PulseAllowlist.removedAt)));
    }
    const after = {
      sla: patch.sla ?? before.sla,
      maxAccountLocks: patch.maxAccountLocks ?? before.maxAccountLocks,
      maxBlockHours: patch.maxBlockHours ?? before.maxBlockHours,
      maxAutoBlocksPerHour: patch.maxAutoBlocksPerHour ?? before.maxAutoBlocksPerHour,
      allowlist: wanted ?? before.allowlist,
    };
    await tx.insert(PulsePolicyVersions).values({ version: before.version + 1, snapshot: after, reason: reason.trim(), changedBy: userId(actor) });
    await auditPulse(tx, actor, "policy.changed", { type: "policy", id: `v${before.version + 1}` }, { before: { ...before, allowlist: before.allowlist }, after, reason: reason.trim(), request });
  });
  await refreshEnforcement();
  return getPolicy();
}

/** Stops (or resumes) every AUTOMATIC block and throttle at once. Alerts carry on. */
export async function setKillSwitch(actor: Actor, on: boolean, reason: string, request?: RequestContext): Promise<void> {
  if (reason.trim().length < 5) throw new ApiError("Say why.", 422);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulsePolicy).set({ killSwitch: on, killReason: reason.trim(), killChangedBy: userId(actor), killChangedAt: new Date() }).where(eq(PulsePolicy.id, 1));
    await auditPulse(tx, actor, on ? "killswitch.on" : "killswitch.off", { type: "policy", id: "kill_switch" }, { reason: reason.trim(), request });
  });
  await refreshEnforcement();
}
