/**
 * Consent withdrawal reaches Publishing here, in the same flow that recorded it:
 *  · a live or scheduled post that uses the person's media is taken down (all channels), with a
 *    takedown row per channel and a manual task wherever a person has to remove it;
 *  · a post not yet scheduled (draft, in review, changes, approved) is blocked: it goes to "changes"
 *    and has to be fixed (blur the face or drop the photo) before it can go anywhere.
 * The consent register counts and lists the live posts through the two registered hooks.
 */
import { and, inArray, notInArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { subscribe, systemActor, type Actor, type DomainEvent } from "@/modules/core/public";
import { StudioPosts } from "../../db/schema";
import { StudioEvents } from "../events";
import { registerLivePostCounter, registerLivePostLister } from "../consent";
import { auditPost } from "./access";
import { gateProblems } from "./gate";
import { addEvent } from "./lifecycle";
import { takedownIn } from "./takedown";

interface Withdrawn {
  personId: string;
  scopes: string[];
  withdrawnBy: string | null;
  reason: string;
  assetIds: string[];
}

const overlaps = (ids: string[]) => sql`${StudioPosts.assetIds} && ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}]::uuid[]`;

export async function applyWithdrawal(event: Pick<DomainEvent<Withdrawn>, "payload" | "actorId">, tx: Parameters<Parameters<typeof dbClient.db.transaction>[0]>[0]): Promise<{ takenDown: string[]; blocked: string[] }> {
  const { assetIds, reason } = event.payload;
  const by = event.payload.withdrawnBy ?? event.actorId;
  const actor: Actor = by ? { type: "USER", constituentId: by } : systemActor("consent-withdrawal");
  const out = { takenDown: [] as string[], blocked: [] as string[] };
  if (!assetIds?.length) return out;
  const posts = await tx.select().from(StudioPosts).where(and(overlaps(assetIds), notInArray(StudioPosts.status, ["taken_down", "declined"]))).for("update");
  for (const post of posts) {
    // Only posts that are no longer clear are affected: another valid consent, or a blur, may still cover them.
    if (!(await gateProblems(post, tx)).length) continue;
    if (post.status === "published" || post.status === "scheduled") {
      await takedownIn(tx, post.id, { kind: "consent_withdrawn", reason, by, actor });
      out.takenDown.push(post.id);
    } else {
      await tx.update(StudioPosts).set({ status: "changes", approvedHash: null, approvedAt: null, approvedVersionIds: [], reviewRound: post.reviewRound + 1, updatedAt: new Date() }).where(inArray(StudioPosts.id, [post.id]));
      await addEvent(tx, post.id, by, "Blocked: consent was withdrawn for someone in its photos or video");
      await auditPost(tx, { actor }, "post.blocked_consent", post.id, { previousStatus: post.status }, reason);
      out.blocked.push(post.id);
    }
  }
  return out;
}

export function registerConsentHooks(): void {
  subscribe<Withdrawn>(StudioEvents.CONSENT_WITHDRAWN, "studio.publishing.consent-withdrawn", async (event, tx) => {
    await applyWithdrawal(event, tx);
  });

  registerLivePostCounter(async (ids) => {
    const [r] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(StudioPosts).where(and(overlaps(ids), inArray(StudioPosts.status, ["published", "scheduled"])));
    return r?.n ?? 0;
  });
  registerLivePostLister(async (ids) => {
    const rows = await dbClient.db.select({ id: StudioPosts.id, title: StudioPosts.title, status: StudioPosts.status }).from(StudioPosts).where(and(overlaps(ids), inArray(StudioPosts.status, ["published", "scheduled", "approved", "in_review"])));
    return rows;
  });
}
