/**
 * Posts: making one from a design, video or photo, listing, reading, editing words and deleting.
 *
 * A post is a snapshot of what it publishes (the assets inside it and a content hash). Anything that
 * changes what reviewers saw sends an approved post back to review as a new round.
 */
import { randomUUID } from "crypto";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssets, StudioCampaigns, StudioPostChannels, StudioPosts } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { assetDtos, type AssetDto } from "../library/assetDto";
import type { Viewer as LibViewer } from "../library/access";
import { clearAssetUsage, setAssetUsage } from "../library/usage";
import { linkRequestWork } from "../work/requestFlow";
import { campaignOf, setCampaign } from "../work/campaigns";
import { viewerFor } from "../work/access";
import { assetsInReach, auditPost, mustSee, visiblePosts, workCaller, type Caller, type PostRow, type Reader } from "./access";
import { postDtos, type PostDto } from "./dto";
import { gateProblems } from "./gate";
import { addEvent, hasDecisions, resetPartnerApprovals, sendBackToReview } from "./lifecycle";
import { hasPossibleMinors, readSubject } from "./subject";

const PLATFORMS = ["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"] as const;
export const ChannelInput = z.object({
  platform: z.enum(PLATFORMS),
  caption: z.string().max(5000),
  altText: z.string().max(1500),
});
const Channels = z
  .array(ChannelInput)
  .min(1, "Choose at least one channel")
  .max(7)
  .refine((l) => new Set(l.map((c) => c.platform)).size === l.length, "Each channel can appear once")
  .refine((l) => l.every((c) => c.platform === "youtube" || c.altText.trim().length >= 10), "Add alt text for every channel, so people using screen readers know what's in it");
const Sensitive = z.array(z.string().trim().min(1).max(40)).max(10);

export const CreatePost = z.object({
  title: z.string().trim().max(200).default(""),
  subject: z.object({ kind: z.enum(["design", "video", "photo"]), id: z.uuid() }),
  channels: Channels,
  sensitive: Sensitive.default([]),
  campaign: z.string().trim().max(120).nullable().default(null),
});
export const UpdatePost = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  channels: Channels.optional(),
  sensitive: Sensitive.optional(),
  campaign: z.string().trim().max(120).nullable().optional(),
  partnerRequired: z.boolean().optional(),
});

const channelKey = (postId: string, platform: string) => `studio:post:${postId}:${platform}`;

export async function loadPost(id: string, db: DbOrTx = dbClient.db): Promise<PostRow> {
  const [row] = await db.select().from(StudioPosts).where(eq(StudioPosts.id, id));
  if (!row) throw new ApiError("Post not found", 404);
  return row;
}

async function assertCampaign(name: string | null): Promise<void> {
  if (!name) return;
  const [c] = await dbClient.db.select({ id: StudioCampaigns.id }).from(StudioCampaigns).where(sql`lower(${StudioCampaigns.name}) = lower(${name})`);
  if (!c) throw new ApiError("That campaign doesn't exist", 422, "CAMPAIGN_NOT_FOUND");
}

// ── Reading ───────────────────────────────────────────────────────────────

export async function listPosts(r: Reader, range: { from?: Date; to?: Date } = {}): Promise<{ rows: PostDto[]; names: Record<string, string> }> {
  const conds = [range.from ? gte(sql`coalesce(${StudioPosts.scheduledAt}, ${StudioPosts.createdAt})`, range.from.toISOString()) : undefined, range.to ? lte(sql`coalesce(${StudioPosts.scheduledAt}, ${StudioPosts.createdAt})`, range.to.toISOString()) : undefined].filter((x) => !!x);
  const rows = await dbClient.db
    .select()
    .from(StudioPosts)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(sql`coalesce(${StudioPosts.scheduledAt}, ${StudioPosts.createdAt})`))
    .limit(1000);
  return postDtos(await visiblePosts(r, rows), r);
}

export async function postsByIds(ids: string[], r: Reader): Promise<{ rows: PostDto[]; names: Record<string, string> }> {
  if (!ids.length) return { rows: [], names: {} };
  const rows = await dbClient.db.select().from(StudioPosts).where(inArray(StudioPosts.id, ids));
  return postDtos(await visiblePosts(r, rows), r);
}

export interface PostDetail {
  post: PostDto & { gate: string[]; assets: AssetDto[] };
  names: Record<string, string>;
}

export async function getPost(r: Reader, lib: LibViewer, id: string): Promise<PostDetail> {
  const row = await mustSee(r, await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, id)).then((x) => x[0]));
  const { rows, names } = await postDtos([row], r);
  const assetRows = row.assetIds.length ? await dbClient.db.select().from(StudioAssets).where(inArray(StudioAssets.id, row.assetIds)) : [];
  return { post: { ...rows[0], gate: await gateProblems(row), assets: await assetDtos(lib, assetRows) }, names };
}

// ── Making ────────────────────────────────────────────────────────────────

export async function createPost(c: Caller, r: Reader, input: z.infer<typeof CreatePost>): Promise<string> {
  c.need(P.EDIT);
  const s = await readSubject(input.subject.kind, input.subject.id);
  if (c.scoped && s.ownerId !== c.userId) {
    if (!(await assetsInReach(r, s.assetIds))) throw new ApiError("That isn't in your chapter or project.", 403, "OUT_OF_SCOPE");
  }
  await assertCampaign(input.campaign);
  const inherited = input.campaign ?? (input.subject.kind === "design" || input.subject.kind === "video" ? await campaignOf(input.subject.kind, input.subject.id) : null);
  const sensitive = [...new Set([...input.sensitive, ...((await hasPossibleMinors(s.assetIds)) ? ["children"] : [])])];
  const id = randomUUID();
  const title = input.title.trim() || s.title || "Untitled post";
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(StudioPosts).values({
      id,
      title,
      subjectKind: s.kind,
      subjectId: s.id,
      assetIds: s.assetIds,
      blurred: s.blurred,
      sensitive,
      preview: s.preview,
      aiLabels: s.aiLabels,
      subjectHash: s.hash,
      authorId: c.userId,
    });
    await tx.insert(StudioPostChannels).values(input.channels.map((ch) => ({ postId: id, platform: ch.platform, caption: ch.caption, altText: ch.altText, publishKey: channelKey(id, ch.platform) })));
    await addEvent(tx, id, c.userId, "Created");
    await setAssetUsage("post", id, title, s.assetIds, tx);
    if (s.requestId) {
      try {
        await linkRequestWork(s.requestId, "post", id, title, c.userId, tx);
      } catch (e) {
        // A closed request just doesn't get the link; the post is still valid.
        if (!(e instanceof ApiError) || e.statusCode >= 500) throw e;
      }
    }
    await auditPost(tx, c, "post.created", id, { title, subject: `${s.kind}:${s.id}`, channels: input.channels.map((x) => x.platform), sensitive });
  });
  if (inherited) await setCampaign(await viewerFor(c.userId), workCaller(c), "post", id, inherited);
  return id;
}

// ── Editing words ─────────────────────────────────────────────────────────

export async function updatePost(c: Caller, id: string, patch: z.infer<typeof UpdatePost>): Promise<void> {
  const before = await loadPost(id);
  if (before.authorId !== c.userId && !c.can(P.PUBLISH) && !c.isLead) throw new ApiError("Only the author or the comms team can edit it", 403, "NOT_AUTHOR");
  if (before.status === "published" || before.status === "taken_down") throw new ApiError("It's already out. Take it down and make a new post to change it.", 409, "ALREADY_OUT");
  if (patch.campaign !== undefined) await assertCampaign(patch.campaign);

  await dbClient.db.transaction(async (tx) => {
    const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, id)).for("update");
    const existing = await tx.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, id));
    let content = false;
    const set: Partial<typeof StudioPosts.$inferInsert> = {};
    if (patch.title !== undefined && patch.title !== post.title) {
      set.title = patch.title;
      content = true;
    }
    if (patch.sensitive && [...patch.sensitive].sort().join("|") !== [...post.sensitive].sort().join("|")) {
      set.sensitive = [...new Set(patch.sensitive)];
      content = true;
    }
    if (patch.partnerRequired !== undefined) set.partnerRequired = patch.partnerRequired;
    if (patch.channels) {
      const wanted = new Map(patch.channels.map((ch) => [ch.platform, ch]));
      for (const row of existing) {
        const w = wanted.get(row.platform);
        if (!w) {
          await tx.delete(StudioPostChannels).where(eq(StudioPostChannels.id, row.id));
          content = true;
        } else if (w.caption !== row.caption || w.altText !== row.altText) {
          await tx.update(StudioPostChannels).set({ caption: w.caption, altText: w.altText, updatedAt: new Date() }).where(eq(StudioPostChannels.id, row.id));
          content = true;
        }
      }
      for (const ch of patch.channels) {
        if (existing.some((e) => e.platform === ch.platform)) continue;
        await tx.insert(StudioPostChannels).values({ postId: id, platform: ch.platform, caption: ch.caption, altText: ch.altText, publishKey: channelKey(id, ch.platform) });
        content = true;
      }
    }
    if (Object.keys(set).length) await tx.update(StudioPosts).set({ ...set, updatedAt: new Date() }).where(eq(StudioPosts.id, id));
    if (content) {
      const reviewed = post.status === "approved" || post.status === "scheduled" || (post.status === "in_review" && (await hasDecisions(tx, post)));
      if (reviewed) await sendBackToReview(tx, { ...post, ...set } as PostRow, { actor: c.actor, request: c.request, by: c.userId }, "Edited, needs review again");
      else {
        if (post.status === "declined") await tx.update(StudioPosts).set({ status: "draft", declineReason: null }).where(eq(StudioPosts.id, id));
        await resetPartnerApprovals(tx, id);
        await addEvent(tx, id, c.userId, "Edited");
      }
    }
    await auditPost(tx, c, "post.edited", id, { fields: Object.keys(patch), contentChanged: content });
  });
  if (patch.campaign !== undefined) await setCampaign(await viewerFor(c.userId), workCaller(c), "post", id, patch.campaign);
}

export async function deletePost(c: Caller, id: string): Promise<void> {
  const [post] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, id));
  if (!post) return;
  if (post.authorId !== c.userId && !c.isLead) throw new ApiError("Only the author or the comms lead can delete it", 403, "NOT_AUTHOR");
  if (post.status === "scheduled" || post.status === "published") throw new ApiError("It's scheduled or live. Take it down instead.", 409, "LIVE");
  if (post.status === "taken_down") throw new ApiError("A post that was taken down is kept for the record.", 409, "KEPT");
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioPosts).where(eq(StudioPosts.id, id));
    await clearAssetUsage("post", id, tx);
    await auditPost(tx, c, "post.deleted", id, { title: post.title, status: post.status });
  });
}
