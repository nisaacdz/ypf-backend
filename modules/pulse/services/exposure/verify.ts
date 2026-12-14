/**
 * "Fixed" only counts after verification (FX-4). Built-in findings are re-checked on the spot (the same check runs again
 * and only a clean answer closes them). Findings that came from a CI tool close when that tool's next full scan no longer
 * reports them (the pipeline posts it; see ingest). A pen-test finding is closed by a second person who re-tested it.
 */
import { eq } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseFindings } from "../../db/schema/exposure";
import { clearFindingAlerts } from "./alerts";
import { DAY_MS, OPEN_STATUSES, addEvent, audit, db, refOf, type Caller, type Viewer } from "./common";
import { loadFinding } from "./findings";
import { requireCanAct } from "./updates";
import { groupOf, runBuiltinScan } from "./scans/runner";

export interface VerifyResult {
  closed: boolean;
  /** A check really ran now. False when the finding can only be verified by its tool's next scan or by a person. */
  rechecked: boolean;
  message: string;
}

async function close(caller: Caller, id: string, refNo: number, text: string, firstSeen: Date, dueAt: Date): Promise<void> {
  const now = new Date();
  const days = Math.max(1, Math.round((now.getTime() - firstSeen.getTime()) / DAY_MS));
  await db().transaction(async (tx) => {
    await tx.update(PulseFindings).set({ status: "closed", closedAt: now, updatedAt: now }).where(eq(PulseFindings.id, id));
    await addEvent(tx, id, null, "verify", `${text}: closed in ${days} day${days > 1 ? "s" : ""}${now <= dueAt ? ", within the deadline" : ", after the deadline"}`);
    await audit(tx, caller, "finding.verified_closed", { type: "pulse_finding", id }, { metadata: { ref: refOf(refNo), days } });
  });
  await clearFindingAlerts(id, "Verified fixed");
}

export async function verifyFinding(caller: Caller, v: Viewer, id: string): Promise<VerifyResult> {
  const { f, asset } = await loadFinding(v, id);
  requireCanAct(v, f);
  if (!OPEN_STATUSES.includes(f.status as never)) throw new ApiError("Only an open finding can be verified.", 409);
  const group = f.kind === "surface" || f.kind === "email" ? groupOf(f.ruleFamily) : null;
  if (group) {
    const out = await runBuiltinScan(asset, { trigger: "verify", caller, only: [group], closeFound: false });
    if (!out.completed.includes(group)) throw new ApiError(`The check could not run just now (${out.failed[0]?.error ?? "unknown"}). Try again in a few minutes.`, 502, "CHECK_FAILED");
    if (out.fingerprints.has(f.fingerprint)) {
      await addEvent(db(), id, caller.actor.constituentId, "verify", "Verify scan: still present");
      return { closed: false, rechecked: true, message: "The check still finds it, so it stays open." };
    }
    await close(caller, id, f.refNo, "Verify scan clean", f.firstSeenAt, f.dueAt);
    return { closed: true, rechecked: true, message: "Verify scan clean. Closed." };
  }
  if (f.kind === "manual") {
    if (!v.manage) throw new ApiError("An analyst or the lead re-tests a pen-test finding and closes it.", 403);
    if (f.ownerId === caller.actor.constituentId) throw new ApiError("You own this finding, so someone else must confirm the fix.", 403, "SOD_SELF_APPROVAL");
    if (f.status !== "fixed_pending_verify") throw new ApiError("Wait until the owner marks it fixed, then re-test it.", 409);
    await close(caller, id, f.refNo, "Re-tested and confirmed fixed by a second person", f.firstSeenAt, f.dueAt);
    return { closed: true, rechecked: true, message: "Re-test recorded. Closed." };
  }
  await addEvent(db(), id, caller.actor.constituentId, "verify", "Verify requested: waiting for the next scan of the pipeline");
  return { closed: false, rechecked: false, message: "This one comes from the code scanner in GitHub. It closes when the next scan of the main branch no longer reports it. To run that scan now, start the Security scan workflow from the repository's Actions tab." };
}
