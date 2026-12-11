/**
 * Takedown: one action removes a post from every channel, and a withdrawn consent starts it by itself.
 *
 *  · live on a channel the adapter can delete from: deleted, recorded;
 *  · live on a channel it can't (every channel today, the manual adapter): a task for a person to remove it by hand;
 *  · scheduled or waiting: cancelled before it goes out.
 * Each channel gets a `takedowns` row, so the log shows exactly what happened where.
 */
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { publishEvent, type Actor, type RequestContext, type Tx } from "@/modules/core/public";
import { StudioPostChannels, StudioPosts, StudioSocialAccounts, StudioTakedowns, type PlatformName } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { StudioEvents } from "../events";
import { auditPost, type Caller } from "./access";
import { adapterFor, PLATFORM_LABEL } from "./adapters";
import { addEvent } from "./lifecycle";

export const TakedownBody = z.object({ ids: z.array(z.uuid()).min(1).max(50), reason: z.string().trim().min(5, "Record why").max(1000) });
export const Removed = z.object({ platform: z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"]) });

export interface TakedownResult {
  post: string;
  platform: PlatformName;
  result: string;
}

interface Why {
  kind: "consent_withdrawn" | "other";
  reason: string;
  by: string | null;
  actor: Actor;
  request?: RequestContext;
}

/** Takes one post down inside the caller's transaction. Returns what happened per channel. */
export async function takedownIn(tx: Tx, postId: string, why: Why): Promise<TakedownResult[]> {
  const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, postId)).for("update");
  if (!post) throw new ApiError("Post not found", 404);
  const channels = await tx.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, postId)).orderBy(StudioPostChannels.platform);
  const accounts = await tx.select().from(StudioSocialAccounts);
  const results: TakedownResult[] = [];
  const log = async (ch: (typeof channels)[number], result: "deleted" | "cancelled" | "manual_task" | "failed", detail: string, label: string) => {
    await tx.insert(StudioTakedowns).values({ postId, postChannelId: ch.id, reasonKind: why.kind, reason: why.reason, requestedBy: why.by, result, detail });
    results.push({ post: post.title, platform: ch.platform, result: label });
    await publishEvent(tx, { type: StudioEvents.POST_TAKEN_DOWN, aggregate: { type: "studio_post", id: postId }, payload: { postId, channelId: ch.id, reason: why.kind }, actor: why.actor });
  };
  for (const ch of channels) {
    if (ch.status === "taken_down" || (ch.status === "manual" && ch.manualKind === "remove")) continue; // nothing left to do, or already a task
    if (ch.status === "published") {
      const acc = accounts.find((a) => a.platform === ch.platform);
      const out = await adapterFor(ch.platform).remove({ id: acc?.id ?? "", platform: ch.platform, name: acc?.name ?? "", handle: acc?.handle ?? "" }, { externalPostId: ch.externalPostId, url: ch.url });
      if (out.kind === "deleted") {
        await tx.update(StudioPostChannels).set({ status: "taken_down", error: null, updatedAt: new Date() }).where(eq(StudioPostChannels.id, ch.id));
        await log(ch, "deleted", "Deleted through the platform", "Deleted");
      } else {
        await tx.update(StudioPostChannels).set({ status: "manual", manualKind: "remove", error: out.instructions, updatedAt: new Date() }).where(eq(StudioPostChannels.id, ch.id));
        await log(ch, "manual_task", out.instructions, "Manual task created");
      }
    } else {
      await tx.update(StudioPostChannels).set({ status: "taken_down", manualKind: null, error: null, updatedAt: new Date() }).where(eq(StudioPostChannels.id, ch.id));
      await log(ch, "cancelled", "Stopped before it went out", "Cancelled before publishing");
    }
  }
  await tx.update(StudioPosts).set({ status: "taken_down", updatedAt: new Date() }).where(eq(StudioPosts.id, postId));
  await addEvent(tx, postId, why.by, `Taken down: ${why.reason}`.slice(0, 400));
  await auditPost(tx, why, "post.taken_down", postId, { channels: results.map((r) => `${r.platform}=${r.result}`), kind: why.kind, previousStatus: post.status }, why.reason);
  return results;
}

export async function takedown(c: Caller, ids: string[], reason: string): Promise<TakedownResult[]> {
  c.need(P.CONSENT_WITHDRAW);
  const out: TakedownResult[] = [];
  await dbClient.db.transaction(async (tx) => {
    for (const id of [...new Set(ids)]) {
      const [post] = await tx.select({ status: StudioPosts.status, title: StudioPosts.title }).from(StudioPosts).where(eq(StudioPosts.id, id));
      if (!post) throw new ApiError("Post not found", 404);
      if (post.status === "taken_down") continue;
      if (!["approved", "scheduled", "published"].includes(post.status)) throw new ApiError(`"${post.title}" isn't scheduled or live, so there is nothing to take down.`, 409, "NOT_LIVE");
      out.push(...(await takedownIn(tx, id, { kind: "other", reason, by: c.userId, actor: c.actor, request: c.request })));
    }
  });
  return out;
}

/** A person removed it by hand: closes the task. */
export async function confirmRemoved(c: Caller, postId: string, platform: PlatformName): Promise<void> {
  c.need(P.CONSENT_WITHDRAW);
  await dbClient.db.transaction(async (tx) => {
    const [ch] = await tx.select().from(StudioPostChannels).where(and(eq(StudioPostChannels.postId, postId), eq(StudioPostChannels.platform, platform))).for("update");
    if (!ch || ch.status !== "manual" || ch.manualKind !== "remove") throw new ApiError("There's no removal waiting on that channel.", 409, "NOT_WAITING");
    await tx.update(StudioPostChannels).set({ status: "taken_down", manualKind: null, error: null, updatedAt: new Date() }).where(eq(StudioPostChannels.id, ch.id));
    await tx.update(StudioTakedowns).set({ doneAt: new Date(), doneBy: c.userId }).where(and(eq(StudioTakedowns.postChannelId, ch.id), eq(StudioTakedowns.result, "manual_task"), isNull(StudioTakedowns.doneAt)));
    await addEvent(tx, postId, c.userId, `${PLATFORM_LABEL[platform]}: removed by hand`);
    await auditPost(tx, c, "post.removal_confirmed", postId, { platform });
  });
}


