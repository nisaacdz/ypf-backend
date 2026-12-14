/** Days allowed to fix a finding, by severity. One policy row, changed by the lead with the approval PIN. */
import { eq } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseSlaPolicy } from "../../db/schema/exposure";
import { DAY_MS, SEVERITIES, audit, db, type Caller, type Severity } from "./common";

export type SlaDays = Record<Severity, number>;
const DEFAULTS: SlaDays = { critical: 2, high: 7, medium: 30, low: 90 };

export async function getSla(): Promise<{ days: SlaDays; version: number; changedBy: string | null; changedAt: string }> {
  const [r] = await db().select().from(PulseSlaPolicy).where(eq(PulseSlaPolicy.id, 1));
  const days = { ...DEFAULTS, ...((r?.days as Partial<SlaDays> | undefined) ?? {}) };
  return { days, version: r?.version ?? 0, changedBy: r?.changedBy ?? null, changedAt: (r?.changedAt ?? new Date()).toISOString() };
}

export function dueFrom(days: SlaDays, severity: Severity, from: Date = new Date()): Date {
  return new Date(from.getTime() + days[severity] * DAY_MS);
}

export async function setSla(caller: Caller, days: SlaDays) {
  for (const s of SEVERITIES) if (!Number.isInteger(days[s]) || days[s] < 1 || days[s] > 365) throw new ApiError("Each deadline must be a whole number of days between 1 and 365.", 422);
  for (let i = 1; i < SEVERITIES.length; i++) if (days[SEVERITIES[i]] < days[SEVERITIES[i - 1]]) throw new ApiError("A less serious finding can't have a shorter deadline than a more serious one.", 422);
  const before = await getSla();
  await db().transaction(async (tx) => {
    await tx
      .insert(PulseSlaPolicy)
      .values({ id: 1, days, version: before.version + 1, changedBy: caller.actor.constituentId, changedAt: new Date() })
      .onConflictDoUpdate({ target: PulseSlaPolicy.id, set: { days, version: before.version + 1, changedBy: caller.actor.constituentId, changedAt: new Date() } });
    await audit(tx, caller, "sla.changed", { type: "pulse_sla", id: "1" }, { before: before.days, after: days });
  });
  return getSla();
}
