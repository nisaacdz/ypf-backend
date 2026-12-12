/**
 * Partner approval by private link. A partner named in a post gets a link, sees only that post
 * (its preview and captions, never the library) and approves it or asks for changes.
 *
 *  · the token is random, only its hash is looked up, and it expires (14 days);
 *  · every dead link (unknown, expired, revoked, post gone) gets the same answer, so a guess learns nothing;
 *  · a picture with blurred faces is served already blurred by the server, never the original;
 *  · a partner who asks for changes pulls an approved or scheduled post back to review.
 */
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import sharp from "sharp";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { systemActor, type RequestContext } from "@/modules/core/public";
import { StudioAssets, StudioAssetVersions, StudioCreativeMedia, StudioDesigns, StudioFaceRegions, StudioPartnerApprovals, StudioPostChannels, StudioPosts } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { readBlob } from "../blobs";
import { hashToken, newToken } from "../library/tokens";
import { auditPost, mustSee, type Caller, type Reader } from "./access";
import { PARTNER_CONTEXT } from "./dto";
import { addEvent, sendBackToReview } from "./lifecycle";
import { loadPost } from "./posts";

const DAYS = 14;
export const PartnerAsk = z.object({ partner: z.string().trim().min(2, "Name the partner").max(120), email: z.email("Check the email").max(200) });
export const PartnerAnswer = z.object({
  decision: z.enum(["approved", "changes"]),
  note: z.string().trim().max(1000).default(""),
  name: z.string().trim().min(2, "Add your name").max(120),
});

const DEAD = () => new ApiError("This link isn't valid any more. Ask YPF Africa for a new one.", 404, "LINK_DEAD");

// ── The team asks ─────────────────────────────────────────────────────────

/** Returns the link's token. It is shown to the team again while the partner hasn't answered (kept encrypted). */
export async function requestPartnerApproval(c: Caller, r: Reader, id: string, partner: string, email: string): Promise<string> {
  c.need(P.PUBLISH);
  const post = await mustSee(r, await loadPost(id));
  if (["published", "taken_down", "declined"].includes(post.status)) throw new ApiError("This post is closed, so a partner can't approve it any more.", 409, "CLOSED");
  const t = await newToken("pa", PARTNER_CONTEXT);
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(StudioPartnerApprovals).values({ postId: id, partner, email, tokenHash: t.hash, tokenEncrypted: t.encrypted, expiresAt: new Date(Date.now() + DAYS * 86_400_000), requestedBy: c.userId });
    await tx.update(StudioPosts).set({ partnerRequired: true, updatedAt: new Date() }).where(eq(StudioPosts.id, id));
    await addEvent(tx, id, c.userId, `Asked ${partner} to approve`);
    await auditPost(tx, c, "partner.requested", id, { partner, expiresInDays: DAYS });
  });
  return t.token;
}

// ── The partner (no account) ──────────────────────────────────────────────

async function liveApproval(token: string) {
  if (typeof token !== "string" || token.length < 12 || token.length > 200) throw DEAD();
  const [a] = await dbClient.db.select().from(StudioPartnerApprovals).where(eq(StudioPartnerApprovals.tokenHash, hashToken(token)));
  if (!a || a.revokedAt || a.expiresAt.getTime() < Date.now()) throw DEAD();
  const [post] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, a.postId));
  if (!post || post.status === "taken_down" || post.status === "declined") throw DEAD();
  return { a, post };
}

const approvalDto = (a: typeof StudioPartnerApprovals.$inferSelect, token: string) => ({
  token,
  partner: a.partner,
  email: "",
  status: a.status,
  note: a.note,
  requestedBy: "",
  requestedAt: a.requestedAt.toISOString(),
  decidedAt: a.decidedAt?.toISOString() ?? null,
  decidedBy: a.decidedByName,
});

/** What the partner may see: this post, nothing else. No names of YPF staff, no consent or library details. */
export async function partnerView(token: string) {
  const { a, post } = await liveApproval(token);
  const channels = await dbClient.db.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, post.id)).orderBy(asc(StudioPostChannels.createdAt));
  const mine = post.assetIds.length ? await dbClient.db.select().from(StudioAssets).where(inArray(StudioAssets.id, post.assetIds)) : [];
  const blurredIds = [...new Set(Object.values(post.blurred).flat())];
  const faces = blurredIds.length ? await dbClient.db.select().from(StudioFaceRegions).where(inArray(StudioFaceRegions.id, blurredIds)) : [];
  const versions = post.subjectKind === "photo" && post.preview ? await dbClient.db.select().from(StudioAssetVersions).where(eq(StudioAssetVersions.id, post.preview)) : [];
  const [design] = post.subjectKind === "design" ? await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, post.subjectId)) : [];

  return {
    post: {
      id: post.id,
      title: post.title,
      subject: { kind: post.subjectKind, id: post.subjectId },
      preview: post.preview,
      channels: channels.map((c) => ({ platform: c.platform, caption: c.caption, altText: c.altText })),
      scheduledAt: post.scheduledAt?.toISOString() ?? null,
      assetIds: post.assetIds,
      blurred: post.blurred,
    },
    approval: approvalDto(a, token),
    assets: mine.map((x) => ({
      id: x.id,
      kind: x.kind,
      title: x.kind === "video" ? "Video" : "Photo",
      src: `/partner/${token}/assets/${x.id}/file`,
      poster: x.kind === "video" && x.blobPoster ? `/partner/${token}/assets/${x.id}/poster` : null,
      width: x.width ?? 0,
      height: x.height ?? 0,
      durationS: x.durationMs == null ? null : Math.round(x.durationMs / 100) / 10,
      takenAt: post.createdAt.toISOString(),
      place: "",
      credit: "",
      eventId: null,
      chapter: "",
      tags: [],
      faces: faces.filter((f) => f.assetId === x.id).map((f) => ({ id: f.id, box: f.box, possibleMinor: false, decision: "blur" as const, personId: null, decidedBy: null, source: "person" as const })),
      groupConsentId: null,
      facesChecked: true,
      versions: versions.filter((v) => v.assetId === x.id).map((v) => ({ id: v.id, label: "", ops: v.opStack, createdAt: v.createdAt.toISOString(), createdBy: "", ai: v.ai, exported: false })),
      uploadedBy: "",
      uploadedAt: post.createdAt.toISOString(),
      archived: false,
      consentStatus: "clear" as const,
      aiTouched: x.aiTouched,
      usedIn: [],
      collections: [],
      droppedBy: null,
    })),
    design: design
      ? {
          id: design.id,
          title: design.title,
          templateId: null,
          variants: design.variants,
          ownerId: "",
          updatedAt: design.updatedAt.toISOString(),
          requestId: null,
          copy: [],
          brandCheck: null,
          aiUsed: [],
          campaign: null,
        }
      : null,
  };
}

export async function partnerDecide(token: string, answer: z.infer<typeof PartnerAnswer>, request?: RequestContext): Promise<void> {
  const { a, post } = await liveApproval(token);
  if (["published"].includes(post.status)) throw new ApiError("This post is already out, so it can't be changed.", 409, "CLOSED");
  if (answer.decision === "changes" && answer.note.trim().length < 5) throw new ApiError("Say what should change", 422);
  const actor = systemActor("partner-link");
  await dbClient.db.transaction(async (tx) => {
    const [fresh] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, post.id)).for("update");
    // One answer per round: only a link still waiting for this partner can be answered. A new review round
    // (resetPartnerApprovals) makes it pending again. The status test is in the update, so two answers at once can't both win.
    const decided = await tx
      .update(StudioPartnerApprovals)
      .set({ status: answer.decision, note: answer.note, decidedByName: answer.name, decidedAt: new Date() })
      .where(and(eq(StudioPartnerApprovals.id, a.id), eq(StudioPartnerApprovals.status, "pending"), isNull(StudioPartnerApprovals.revokedAt)))
      .returning({ id: StudioPartnerApprovals.id });
    if (!decided.length) throw new ApiError("This answer has already been recorded. If the post changes, you'll be asked again.", 409, "ALREADY_DECIDED");
    await addEvent(tx, post.id, null, `${a.partner} ${answer.decision === "approved" ? "approved" : "asked for changes"} (${answer.name})`);
    await auditPost(tx, { actor, request }, "partner.decided", post.id, { partner: a.partner, decision: answer.decision, by: answer.name }, answer.note || undefined);
    if (answer.decision === "changes" && (fresh.status === "approved" || fresh.status === "scheduled")) await sendBackToReview(tx, fresh, { actor, request, by: null }, `${a.partner} asked for changes: needs review again`);
  });
}

// ── Files for the partner's page ──────────────────────────────────────────

/** Blurs the boxes (percent of the picture) so a partner never receives an unblurred face. */
export async function blurBoxes(data: Buffer, boxes: { x: number; y: number; w: number; h: number }[]): Promise<Buffer> {
  const base = await sharp(data).rotate().toBuffer();
  const { width: W, height: H } = await sharp(base).metadata();
  if (!W || !H) return base;
  const patches = [];
  for (const b of boxes) {
    const pad = 0.15;
    const left = Math.max(0, Math.floor(((b.x - b.w * pad) / 100) * W));
    const top = Math.max(0, Math.floor(((b.y - b.h * pad) / 100) * H));
    const width = Math.min(W - left, Math.ceil(((b.w * (1 + 2 * pad)) / 100) * W));
    const height = Math.min(H - top, Math.ceil(((b.h * (1 + 2 * pad)) / 100) * H));
    if (width < 2 || height < 2) continue;
    patches.push({ input: await sharp(base).extract({ left, top, width, height }).blur(Math.max(20, Math.round(width / 6))).toBuffer(), left, top });
  }
  return patches.length ? sharp(base).composite(patches).toBuffer() : base;
}

export async function partnerFile(token: string, assetId: string, which: "file" | "poster") {
  const { post } = await liveApproval(token);
  if (!post.assetIds.includes(assetId)) throw DEAD();
  const [asset] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, assetId));
  const blobId = which === "poster" ? asset?.blobPoster : asset?.blobOriginal;
  const blob = blobId ? await readBlob(blobId) : null;
  if (!asset || !blob) throw DEAD();
  const hide = post.blurred[assetId] ?? [];
  if (which === "file" && hide.length) {
    if (asset.kind !== "photo") throw new ApiError("A preview isn't available for this video.", 409, "NO_PREVIEW");
    const faces = await dbClient.db.select().from(StudioFaceRegions).where(and(eq(StudioFaceRegions.assetId, assetId), isNull(StudioFaceRegions.versionId)));
    return { mime: blob.mime, data: await blurBoxes(blob.data, faces.filter((f) => hide.includes(f.id)).map((f) => f.box)) };
  }
  if (which === "poster" && hide.length) throw new ApiError("A preview isn't available for this video.", 409, "NO_PREVIEW");
  return { mime: blob.mime, data: blob.data };
}

/** Pictures a design embeds (artwork a person added), only those the post's design actually uses. */
export async function partnerMedia(token: string, mediaId: string) {
  const { post } = await liveApproval(token);
  if (post.subjectKind !== "design") throw DEAD();
  const [d] = await dbClient.db.select({ variants: StudioDesigns.variants }).from(StudioDesigns).where(eq(StudioDesigns.id, post.subjectId));
  if (!d || !JSON.stringify(d.variants).includes(`studio-media:${mediaId}`)) throw DEAD();
  const [m] = await dbClient.db.select().from(StudioCreativeMedia).where(eq(StudioCreativeMedia.id, mediaId));
  const blob = m ? await readBlob(m.blobId) : null;
  if (!blob || m.kind !== "image") throw DEAD();
  return { mime: blob.mime, data: blob.data };
}

