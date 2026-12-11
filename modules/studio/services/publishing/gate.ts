/**
 * The consent gate for posts. Every path that schedules, approves or publishes calls `assertGate`:
 * there is no override, and the database repeats the check when a channel's status changes.
 */
import type { DbOrTx } from "@/modules/core/public";
import { ApiError } from "@/shared/types";
import { assertPublishable, ConsentGateError } from "../consent";

export interface GateInput {
  assetIds: string[];
  blurred: Record<string, string[]>;
}

/** Throws ConsentGateError (409, CONSENT_GATE) unless every asset is clear for social use (counting the faces blurred in what is published). */
export const assertGate = (post: GateInput, db?: DbOrTx): Promise<void> => assertPublishable(post.assetIds, "social", { blurred: post.blurred, db });

/** The same check as sentences for the screen: "Photo title: someone identifiable has no consent recorded". */
export async function gateProblems(post: GateInput, db?: DbOrTx): Promise<string[]> {
  try {
    await assertGate(post, db);
    return [];
  } catch (e) {
    if (e instanceof ConsentGateError) return e.problems.map((p) => `${p.title}: ${p.reasons[0] ?? p.status.replace(/_/g, " ")}`);
    throw e;
  }
}

/** The database trigger's refusal, as the same error the service raises. */
export function asGateError(e: unknown): ApiError | null {
  const msg = (e as { message?: string; cause?: { message?: string } })?.cause?.message ?? (e as { message?: string })?.message ?? "";
  return msg.includes("CONSENT_GATE") ? new ApiError("A photo or video in this post isn't cleared for this use any more.", 409, "CONSENT_GATE") : null;
}
