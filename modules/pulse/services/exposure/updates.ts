/**
 * Moving a finding along: start work, mark fixed (it only sticks after a verify scan), reassign, add notes, link the
 * pull request. Engineers act on their own findings; analysts and the lead on any (see Viewer.manage).
 */
import { eq } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { Constituents } from "@/db/schema/core";
import { PulseFindings } from "../../db/schema/exposure";
import { nameOfPerson } from "./assets";
import { addEvent, audit, db, refOf, type Caller, type Viewer } from "./common";
import { loadFinding, type FindingRow } from "./findings";
import { tellOwner } from "./notify";
import { redactText } from "./redact";

export interface FindingPatch {
  status?: "open" | "in_progress" | "fixed_pending_verify";
  owner?: string;
  note?: string;
  rotated?: boolean;
  prUrl?: string | null;
}

export const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
export const ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/;

/** Engineers may act on their own findings; analysts and the lead on any they can see. */
export function requireCanAct(v: Viewer, f: FindingRow): void {
  if (f.ownerId !== v.constituentId && !v.manage) throw new ApiError("Only the owner, an analyst or the lead can change this finding.", 403);
}

export async function updateFinding(caller: Caller, v: Viewer, id: string, patch: FindingPatch) {
  const { f } = await loadFinding(v, id);
  requireCanAct(v, f);
  if (f.status === "closed" || f.status === "false_positive") throw new ApiError("It's closed. It reopens by itself if a scan finds it again.", 409);
  if (f.status === "risk_accepted" && (patch.status || patch.owner)) throw new ApiError("The risk is accepted for now. Ask the lead to lift that first.", 409);
  if (patch.owner && !v.manage) throw new ApiError("Only an analyst or the lead can hand a finding to someone else.", 403);
  if (patch.prUrl && !PR_URL.test(patch.prUrl)) throw new ApiError("Paste the pull request's GitHub link (https://github.com/…/pull/12).", 422);
  if (patch.rotated && f.kind !== "secret") throw new ApiError("Only a leaked secret needs rotating.", 422);

  const events: { kind: string; text: string }[] = [];
  const set: Partial<typeof PulseFindings.$inferInsert> = { updatedAt: new Date() };
  let ownerName: string | null = null;
  if (patch.owner && patch.owner !== f.ownerId) {
    const [c] = await db().select().from(Constituents).where(eq(Constituents.id, patch.owner));
    if (!c) throw new ApiError("Choose someone from the YPF directory.", 422);
    ownerName = nameOfPerson(c);
    set.ownerId = patch.owner;
    events.push({ kind: "owner", text: `Owner changed to ${ownerName}` });
  }
  if (patch.rotated && !f.rotatedAt) {
    set.rotatedAt = new Date();
    set.rotatedBy = caller.actor.constituentId;
    events.push({ kind: "rotated", text: "Secret rotated at the provider" });
  }
  if (patch.prUrl !== undefined && patch.prUrl !== f.prUrl) {
    set.prUrl = patch.prUrl;
    events.push({ kind: "pr", text: patch.prUrl ? `Pull request linked: ${patch.prUrl}` : "Pull request link removed" });
  }
  if (patch.status && patch.status !== f.status) {
    if (patch.status === "fixed_pending_verify" && f.kind === "secret" && !f.rotatedAt && !patch.rotated) {
      throw new ApiError("Rotate the secret at the provider first and tick \"rotated\". Removing it from the code isn't enough.", 422, "ROTATE_FIRST");
    }
    set.status = patch.status;
    if (patch.status === "open") Object.assign(set, { escalatedAt: null, remindedOn: null });
    events.push({ kind: "status", text: patch.status === "fixed_pending_verify" ? "Marked fixed: waiting for the verify scan" : patch.status === "in_progress" ? "Started work" : "Reopened" });
  }
  const note = patch.note?.trim();
  if (note) events.push({ kind: "comment", text: redactText(note, 2000) });
  if (!events.length) throw new ApiError("Nothing to change.", 422);

  await db().transaction(async (tx) => {
    await tx.update(PulseFindings).set(set).where(eq(PulseFindings.id, id));
    for (const e of events) await addEvent(tx, id, caller.actor.constituentId, e.kind, e.text);
    await audit(tx, caller, "finding.updated", { type: "pulse_finding", id }, { before: { status: f.status, owner: f.ownerId }, after: { status: set.status ?? f.status, owner: set.ownerId ?? f.ownerId }, metadata: { ref: refOf(f.refNo), kinds: events.map((e) => e.kind) } });
  });
  if (set.ownerId) await tellOwner(set.ownerId, f, "is now yours", "info", `exposure-owner:${id}:${Date.now()}`);
}
