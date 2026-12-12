/**
 * Scheduling and publishing.
 *
 * Every route to "live" goes through `runChannel` (or `confirmPosted`), and both check, inside the
 * transaction that changes the channel:
 *   1. the content is still exactly what reviewers approved (else the post goes back to review);
 *   2. the consent gate (no override; the database trigger repeats it);
 *   3. the account is connected.
 * The adapter then publishes (a real platform) or prepares a package for a person to post by hand
 * (the manual adapter, used for every platform until OAuth adapters exist).
 */
import { and, asc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { publishEvent, systemActor, type Actor, type RequestContext, type Tx } from "@/modules/core/public";
import { StudioAssets, StudioPartnerApprovals, StudioPostChannels, StudioPosts, StudioSocialAccounts, type ManualPackageJson, type PlatformName } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { ConsentGateError } from "../consent";
import { StudioEvents } from "../events";
import { auditPost, type Caller, type PostRow } from "./access";
import { adapterFor, PLATFORM_LABEL } from "./adapters";
import { asGateError, assertGate } from "./gate";
import { addEvent, sendBackToReview } from "./lifecycle";
import { loadPost } from "./posts";
import { currentHash } from "./subject";

type By = { actor: Actor; request?: RequestContext; userId: string | null };
const systemBy = (): By => ({ actor: systemActor("studio-publisher"), userId: null });
const byCaller = (c: Caller): By => ({ actor: c.actor, request: c.request, userId: c.userId });

export const When = z.object({ when: z.iso.datetime({ offset: true }).nullable().default(null) });
export const Posted = z.object({ url: z.string().trim().max(500).nullable().default(null) });

const MAX_ATTEMPTS = 3;
const HOSTS: Partial<Record<PlatformName, string[]>> = {
  instagram: ["instagram.com"],
  facebook: ["facebook.com", "fb.com", "fb.watch"],
  linkedin: ["linkedin.com", "lnkd.in"],
  x: ["x.com", "twitter.com"],
  tiktok: ["tiktok.com"],
  youtube: ["youtube.com", "youtu.be"],
  whatsapp: ["whatsapp.com", "wa.me"],
};

/** The link someone pastes when they post by hand: https only, and a host that belongs to that platform. */
export function linkFor(platform: PlatformName, raw: string | null): string | null {
  if (!raw) {
    if (platform === "whatsapp") return null;
    throw new ApiError(`Paste the link of the live ${PLATFORM_LABEL[platform]} post.`, 422);
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError("That isn't a web link.", 422);
  }
  if (u.protocol !== "https:") throw new ApiError("The link must start with https://", 422);
  const hosts = HOSTS[platform];
  if (hosts && !hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) throw new ApiError(`That doesn't look like a ${PLATFORM_LABEL[platform]} link.`, 422);
  return u.toString();
}

/** What a person needs to post by hand. */
async function buildPackage(post: PostRow, ch: typeof StudioPostChannels.$inferSelect, tx: Tx): Promise<ManualPackageJson> {
  const assets = post.assetIds.length ? await tx.select({ id: StudioAssets.id, title: StudioAssets.title, kind: StudioAssets.kind }).from(StudioAssets).where(inArray(StudioAssets.id, post.assetIds)) : [];
  return {
    caption: ch.caption,
    altText: ch.altText,
    hashtags: ch.hashtags,
    files: assets.map((a) => ({ assetId: a.id, title: a.title, kind: a.kind, path: `/library/assets/${a.id}/file` })),
    design: post.subjectKind === "photo" ? null : { kind: post.subjectKind, id: post.subjectId },
    steps: [],
    scheduledFor: ch.scheduledAt?.toISOString() ?? null,
  };
}

/** After a channel changes: a post is published when every channel is. */
async function settlePost(tx: Tx, postId: string): Promise<void> {
  const rows = await tx.select({ status: StudioPostChannels.status }).from(StudioPostChannels).where(eq(StudioPostChannels.postId, postId));
  if (rows.length && rows.every((r) => r.status === "published")) await tx.update(StudioPosts).set({ status: "published", updatedAt: new Date() }).where(and(eq(StudioPosts.id, postId), eq(StudioPosts.status, "scheduled")));
}

// ── Scheduling ────────────────────────────────────────────────────────────

/** Everything that must hold before a post may go on the schedule (or out now). Throws; changes nothing. */
async function assertReady(tx: Tx, post: PostRow): Promise<{ stale: boolean }> {
  const now = await currentHash(post.subjectKind, post.subjectId, tx);
  if (!post.approvedHash || now !== post.approvedHash) return { stale: true };
  await assertGate(post, tx);
  const channels = await tx.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, post.id));
  if (!channels.length) throw new ApiError("Choose at least one channel", 422);
  const accounts = await tx.select().from(StudioSocialAccounts).where(inArray(StudioSocialAccounts.platform, channels.map((c) => c.platform)));
  // YPF can have more than one account on a platform; one connected account is enough.
  const down = channels.filter((c) => !accounts.some((a) => a.platform === c.platform && a.status === "connected"));
  if (down.length) throw new ApiError(`Reconnect ${down.map((c) => PLATFORM_LABEL[c.platform]).join(", ")} in Settings → Accounts first`, 409, "ACCOUNT_NOT_CONNECTED");
  if (post.partnerRequired) {
    const approvals = await tx.select().from(StudioPartnerApprovals).where(and(eq(StudioPartnerApprovals.postId, post.id), isNull(StudioPartnerApprovals.revokedAt)));
    const waiting = approvals.filter((a) => a.status !== "approved");
    if (!approvals.length) throw new ApiError("A partner has to approve this first. Ask them from the post page.", 409, "PARTNER_PENDING");
    if (waiting.length) throw new ApiError(`Waiting for ${waiting.map((a) => a.partner).join(", ")} to approve`, 409, "PARTNER_PENDING");
  }
  return { stale: false };
}

export async function schedulePost(c: Caller, id: string, whenIso: string | null): Promise<void> {
  c.need(P.PUBLISH);
  const when = whenIso ? new Date(whenIso) : new Date();
  if (whenIso && when.getTime() < Date.now() - 60_000) throw new ApiError("Choose a time in the future", 422);
  await scheduleIn(byCaller(c), id, when);
}

async function scheduleIn(by: By, id: string, when: Date): Promise<void> {
  let stale = false;
  try {
    await dbClient.db.transaction(async (tx) => {
      const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, id)).for("update");
      if (!post) throw new ApiError("Post not found", 404);
      if (post.status !== "approved" && post.status !== "scheduled") throw new ApiError("Only approved posts can be scheduled", 409, "NOT_APPROVED");
      if ((await assertReady(tx, post)).stale) {
        await sendBackToReview(tx, post, { ...by, by: by.userId }, "Changed after it was approved: needs review again");
        stale = true;
        return;
      }
      const accounts = await tx.select({ id: StudioSocialAccounts.id, platform: StudioSocialAccounts.platform, status: StudioSocialAccounts.status }).from(StudioSocialAccounts);
      const channels = await tx.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, id));
      for (const ch of channels) {
        if (!["pending", "scheduled", "failed"].includes(ch.status)) continue;
        await tx
          .update(StudioPostChannels)
          .set({ status: "scheduled", scheduledAt: when, accountId: (accounts.find((a) => a.platform === ch.platform && a.status === "connected") ?? accounts.find((a) => a.platform === ch.platform))?.id ?? null, attempts: 0, nextAttemptAt: null, error: null, updatedAt: new Date() })
          .where(eq(StudioPostChannels.id, ch.id));
      }
      await tx.update(StudioPosts).set({ status: "scheduled", scheduledAt: when, updatedAt: new Date() }).where(eq(StudioPosts.id, id));
      await addEvent(tx, id, by.userId, post.status === "scheduled" ? `Moved to ${when.toISOString().slice(0, 16).replace("T", " ")} (UTC)` : `Scheduled for ${when.toISOString().slice(0, 16).replace("T", " ")} (UTC)`);
      await auditPost(tx, { actor: by.actor, request: by.request }, "post.scheduled", id, { at: when.toISOString(), channels: channels.map((x) => x.platform), approvedHash: post.approvedHash });
    });
  } catch (e) {
    throw asGateError(e) ?? e;
  }
  if (stale) throw new ApiError("It changed after it was approved, so it has gone back to review.", 409, "CHANGED_AFTER_APPROVAL");
}

/** Publish now: puts it on the schedule for this moment and runs every channel. Channels the manual adapter can't post become tasks. */
export async function publishNow(c: Caller, id: string): Promise<void> {
  c.need(P.PUBLISH);
  const post = await loadPost(id);
  if (post.status !== "approved" && post.status !== "scheduled") throw new ApiError("Only approved posts can be published", 409, "NOT_APPROVED");
  const by = byCaller(c);
  await scheduleIn(by, id, new Date());
  const channels = await dbClient.db.select({ id: StudioPostChannels.id }).from(StudioPostChannels).where(and(eq(StudioPostChannels.postId, id), eq(StudioPostChannels.status, "scheduled")));
  for (const ch of channels) await runChannel(ch.id, by);
  // A consent or approval problem found on the way comes back as an answer, not a silent failure.
  const after = await loadPost(id);
  if (after.status === "changes" || after.status === "in_review") {
    const [failed] = await dbClient.db.select({ error: StudioPostChannels.error }).from(StudioPostChannels).where(and(eq(StudioPostChannels.postId, id), eq(StudioPostChannels.status, "failed"))).limit(1);
    throw new ApiError(failed?.error ?? "It can't be published right now: it has gone back to its author.", 409, "BLOCKED");
  }
}

// ── The engine ────────────────────────────────────────────────────────────

type Outcome = "published" | "manual" | "blocked" | "retry" | "failed" | "skipped";

/** Publishes one scheduled channel. Safe to call twice: a row that is no longer "scheduled" is skipped. */
export async function runChannel(channelId: string, by: By = systemBy()): Promise<Outcome> {
  try {
    return await dbClient.db.transaction((tx) => runIn(tx, channelId, by));
  } catch (e) {
    const gate = e instanceof ConsentGateError ? e : asGateError(e);
    if (!gate) throw e;
    // The trigger or the gate refused while publishing: block the post, in its own transaction.
    return dbClient.db.transaction(async (tx) => {
      const [ch] = await tx.select().from(StudioPostChannels).where(eq(StudioPostChannels.id, channelId));
      if (ch) await blockPost(tx, ch.postId, gate.message, by);
      return "blocked" as const;
    });
  }
}

async function blockPost(tx: Tx, postId: string, message: string, by: By): Promise<void> {
  await tx
    .update(StudioPostChannels)
    .set({ status: "failed", error: `Blocked by the consent check: ${message}`.slice(0, 500), manualKind: null, updatedAt: new Date() })
    .where(and(eq(StudioPostChannels.postId, postId), inArray(StudioPostChannels.status, ["scheduled", "manual"])));
  await tx.update(StudioPosts).set({ status: "changes", updatedAt: new Date() }).where(and(eq(StudioPosts.id, postId), eq(StudioPosts.status, "scheduled")));
  await addEvent(tx, postId, by.userId, `Stopped by the consent check: ${message}`.slice(0, 400));
  await auditPost(tx, { actor: by.actor, request: by.request }, "post.publish_blocked", postId, { reason: "consent" });
}

async function runIn(tx: Tx, channelId: string, by: By): Promise<Outcome> {
  const [ch] = await tx.select().from(StudioPostChannels).where(and(eq(StudioPostChannels.id, channelId), eq(StudioPostChannels.status, "scheduled"))).for("update", { skipLocked: true });
  if (!ch) return "skipped";
  const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, ch.postId)).for("update");
  if (!post || post.status !== "scheduled") return "skipped";
  const ctx = { actor: by.actor, request: by.request };

  const hash = await currentHash(post.subjectKind, post.subjectId, tx);
  if (!post.approvedHash || hash !== post.approvedHash) {
    await sendBackToReview(tx, post, { ...by, by: by.userId }, "Changed after it was approved: needs review again");
    return "blocked";
  }
  try {
    await assertGate(post, tx);
  } catch (e) {
    if (!(e instanceof ConsentGateError)) throw e;
    await blockPost(tx, post.id, e.message, by);
    return "blocked";
  }

  const [account] = await tx.select().from(StudioSocialAccounts).where(eq(StudioSocialAccounts.platform, ch.platform));
  if (!account || account.status !== "connected") {
    await tx.update(StudioPostChannels).set({ status: "failed", error: "The account needs reconnecting", updatedAt: new Date() }).where(eq(StudioPostChannels.id, ch.id));
    await auditPost(tx, ctx, "post.publish_failed", post.id, { platform: ch.platform, reason: "account" });
    return "failed";
  }

  const adapter = adapterFor(ch.platform);
  const pack = await buildPackage(post, ch, tx);
  try {
    const out = await adapter.publish({ id: account.id, platform: ch.platform, name: account.name, handle: account.handle }, { publishKey: ch.publishKey, caption: ch.caption, altText: ch.altText, hashtags: ch.hashtags, scheduledFor: ch.scheduledAt?.toISOString() ?? null, package: pack });
    if (out.kind === "manual") {
      await tx.update(StudioPostChannels).set({ status: "manual", manualKind: "post", manualPackage: out.package, error: null, accountId: account.id, updatedAt: new Date() }).where(eq(StudioPostChannels.id, ch.id));
      await addEvent(tx, post.id, by.userId, `${PLATFORM_LABEL[ch.platform]}: ready to post by hand`);
      await auditPost(tx, ctx, "post.package_ready", post.id, { platform: ch.platform });
      return "manual";
    }
    await tx
      .update(StudioPostChannels)
      .set({ status: "published", externalPostId: out.externalId, url: out.url, publishedAt: new Date(), publishedBy: by.userId, error: null, accountId: account.id, updatedAt: new Date() })
      .where(eq(StudioPostChannels.id, ch.id));
    await publishEvent(tx, { type: StudioEvents.POST_PUBLISHED, aggregate: { type: "studio_post", id: post.id }, payload: { postId: post.id, channelId: ch.id, accountId: account.id }, actor: by.actor });
    await addEvent(tx, post.id, by.userId, `Published on ${PLATFORM_LABEL[ch.platform]}`);
    await auditPost(tx, ctx, "post.published", post.id, { platform: ch.platform, externalId: out.externalId, hash: post.approvedHash, versions: post.approvedVersionIds });
    await settlePost(tx, post.id);
    return "published";
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const attempts = ch.attempts + 1;
    const message = e instanceof Error ? e.message.slice(0, 300) : "The platform refused it";
    const final = attempts >= MAX_ATTEMPTS;
    await tx
      .update(StudioPostChannels)
      .set(final ? { status: "failed", attempts, error: message, updatedAt: new Date() } : { attempts, error: message, nextAttemptAt: new Date(Date.now() + 2 ** attempts * 5 * 60_000), updatedAt: new Date() })
      .where(eq(StudioPostChannels.id, ch.id));
    await auditPost(tx, ctx, "post.publish_failed", post.id, { platform: ch.platform, attempts, final });
    return final ? "failed" : "retry";
  }
}

/** The sweeper, once a minute: publishes every scheduled channel whose time has come. */
export async function runDue(limit = 25): Promise<number> {
  const due = await dbClient.db
    .select({ id: StudioPostChannels.id })
    .from(StudioPostChannels)
    .where(and(eq(StudioPostChannels.status, "scheduled"), lte(StudioPostChannels.scheduledAt, new Date()), or(isNull(StudioPostChannels.nextAttemptAt), lte(StudioPostChannels.nextAttemptAt, new Date()))))
    .orderBy(asc(StudioPostChannels.scheduledAt))
    .limit(limit);
  let n = 0;
  for (const d of due) {
    try {
      const o = await runChannel(d.id);
      if (o !== "skipped") n++;
    } catch (err) {
      logger.error({ err, channelId: d.id }, "Studio publishing: a channel failed unexpectedly");
    }
  }
  return n;
}

// ── A person posted it by hand ────────────────────────────────────────────

export async function confirmPosted(c: Caller, id: string, platform: PlatformName, rawUrl: string | null): Promise<void> {
  c.need(P.PUBLISH);
  const url = linkFor(platform, rawUrl);
  try {
    await dbClient.db.transaction(async (tx) => {
      const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, id)).for("update");
      if (!post) throw new ApiError("Post not found", 404);
      const [ch] = await tx.select().from(StudioPostChannels).where(and(eq(StudioPostChannels.postId, id), eq(StudioPostChannels.platform, platform))).for("update");
      if (!ch || ch.status !== "manual" || ch.manualKind !== "post") throw new ApiError("There's nothing waiting to be posted on that channel.", 409, "NOT_WAITING");
      if (post.status !== "scheduled") throw new ApiError("This post isn't on the schedule any more.", 409, "NOT_SCHEDULED");
      const now = await currentHash(post.subjectKind, post.subjectId, tx);
      if (!post.approvedHash || now !== post.approvedHash) throw new ApiError("It changed after it was approved. Don't post it; it needs review again.", 409, "CHANGED_AFTER_APPROVAL");
      await assertGate(post, tx);
      await tx
        .update(StudioPostChannels)
        .set({ status: "published", manualKind: null, url, publishedAt: new Date(), publishedBy: c.userId, error: null, updatedAt: new Date() })
        .where(eq(StudioPostChannels.id, ch.id));
      await publishEvent(tx, { type: StudioEvents.POST_PUBLISHED, aggregate: { type: "studio_post", id }, payload: { postId: id, channelId: ch.id, accountId: ch.accountId }, actor: c.actor });
      await addEvent(tx, id, c.userId, `Posted on ${PLATFORM_LABEL[platform]} by hand`);
      await auditPost(tx, c, "post.published", id, { platform, manual: true, url, hash: post.approvedHash, versions: post.approvedVersionIds });
      await settlePost(tx, id);
    });
  } catch (e) {
    throw asGateError(e) ?? e;
  }
}

