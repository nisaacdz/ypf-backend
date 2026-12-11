/**
 * Campaigns: a named push that designs, videos, posts and requests are tagged with.
 *
 * Requests keep their campaign on the request row. Designs, videos and posts keep it in
 * `studio.campaign_links (kind, ref_id)`, so Creative and Publishing don't need a column for it:
 * `campaignOf(kind, id)` and `campaignLinks(kind)` are for them to read. A campaign page lists the work
 * through the loaders Creative and Publishing register in targets.ts.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioCampaignLinks, StudioCampaigns, StudioDesignRequests } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { auditStudio, canAssign, canMakeWork, hasStudioRole, notFound, type Caller, type Viewer } from "./access";
import { listRequests, requireVisible } from "./requests";
import { workTarget, type WorkKind } from "./targets";
import type { DesignRequestDto } from "./requestDto";

type CampaignRow = typeof StudioCampaigns.$inferSelect;
const KINDS: WorkKind[] = ["design", "video", "post"];

export interface CampaignDto {
  id: string;
  name: string;
  start: string;
  end: string;
  goal: string;
  description: string;
  color: string;
  createdBy: string;
  createdAt: string;
}

const dto = (c: CampaignRow): CampaignDto => ({ id: c.id, name: c.name, start: c.startDate, end: c.endDate, goal: c.goal, description: c.description, color: c.color, createdBy: c.createdBy ?? "system", createdAt: c.createdAt.toISOString() });

/** For Creative and Publishing: the campaign name of one design, video or post. */
export async function campaignOf(kind: WorkKind, refId: string): Promise<string | null> {
  const [r] = await dbClient.db
    .select({ name: StudioCampaigns.name })
    .from(StudioCampaignLinks)
    .innerJoin(StudioCampaigns, eq(StudioCampaigns.id, StudioCampaignLinks.campaignId))
    .where(and(eq(StudioCampaignLinks.kind, kind), eq(StudioCampaignLinks.refId, refId)));
  return r?.name ?? null;
}

/** For Creative and Publishing: the campaign name of many records at once, by id. */
export async function campaignNames(kind: WorkKind, refIds: string[]): Promise<Map<string, string>> {
  if (!refIds.length) return new Map();
  const rows = await dbClient.db
    .select({ refId: StudioCampaignLinks.refId, name: StudioCampaigns.name })
    .from(StudioCampaignLinks)
    .innerJoin(StudioCampaigns, eq(StudioCampaigns.id, StudioCampaignLinks.campaignId))
    .where(and(eq(StudioCampaignLinks.kind, kind), inArray(StudioCampaignLinks.refId, refIds)));
  return new Map(rows.map((r) => [r.refId, r.name]));
}

type Content = { posts: unknown[]; designs: unknown[]; videos: unknown[] };

/** The work in each campaign, through the loaders other areas registered (none registered: none listed). */
async function contentFor(campaignIds: string[], v: Viewer): Promise<Map<string, Content>> {
  const out = new Map<string, Content>(campaignIds.map((id) => [id, { posts: [], designs: [], videos: [] }]));
  if (!campaignIds.length) return out;
  const links = await dbClient.db.select().from(StudioCampaignLinks).where(inArray(StudioCampaignLinks.campaignId, campaignIds));
  for (const kind of KINDS) {
    const load = workTarget(kind).load;
    const mine = links.filter((l) => l.kind === kind);
    if (!load || !mine.length) continue;
    const records = (await load(mine.map((l) => l.refId), v)) as { id: string }[];
    const campaignOfRef = new Map(mine.map((l) => [l.refId, l.campaignId]));
    for (const rec of records) {
      const cid = campaignOfRef.get(rec.id);
      if (cid) out.get(cid)?.[`${kind}s` as keyof Content].push(rec);
    }
  }
  return out;
}

export async function listCampaigns(v: Viewer) {
  const rows = await dbClient.db.select().from(StudioCampaigns).orderBy(desc(StudioCampaigns.startDate));
  const [content, board] = await Promise.all([contentFor(rows.map((r) => r.id), v), listRequests(v)]);
  return rows.map((c) => {
    const x = content.get(c.id)!;
    return {
      ...dto(c),
      posts: x.posts.length,
      published: (x.posts as { status?: string }[]).filter((p) => p.status === "published").length,
      designs: x.designs.length,
      videos: x.videos.length,
      requests: board.rows.filter((r) => r.campaign === c.name).length,
    };
  });
}

export async function getCampaign(v: Viewer, id: string) {
  const [c] = await dbClient.db.select().from(StudioCampaigns).where(eq(StudioCampaigns.id, id));
  if (!c) throw notFound("Campaign");
  const [content, board] = await Promise.all([contentFor([c.id], v), listRequests(v)]);
  const x = content.get(c.id)!;
  const requests: DesignRequestDto[] = board.rows.filter((r) => r.campaign === c.name);
  return { campaign: { ...dto(c), posts: x.posts, designs: x.designs, videos: x.videos, requests }, names: board.names };
}

export interface CampaignInput { id?: string; name: string; start: string; end: string; goal: string; description: string; color: string }

export async function saveCampaign(v: Viewer, caller: Caller, input: CampaignInput): Promise<string> {
  if (!hasStudioRole(v.subject, StudioRoles.COMMS_LEAD, StudioRoles.DESIGNER)) throw new ApiError("The comms team manages campaigns", 403);
  const name = input.name.trim();
  if (name.length < 3) throw new ApiError("Name the campaign", 422);
  if (input.end < input.start) throw new ApiError("Check the dates", 422);
  const clash = await dbClient.db.select({ id: StudioCampaigns.id }).from(StudioCampaigns).where(sql`lower(${StudioCampaigns.name}) = lower(${name})`);
  if (clash.some((c) => c.id !== input.id)) throw new ApiError("There's already a campaign with that name", 409);
  const values = { name, startDate: input.start, endDate: input.end, goal: input.goal.trim(), description: input.description.trim(), color: input.color };
  return dbClient.db.transaction(async (tx) => {
    if (input.id) {
      const [before] = await tx.select().from(StudioCampaigns).where(eq(StudioCampaigns.id, input.id)).for("update");
      if (!before) throw notFound("Campaign");
      await tx.update(StudioCampaigns).set({ ...values, updatedAt: new Date() }).where(eq(StudioCampaigns.id, input.id));
      await auditStudio(tx, caller, "studio.campaign_updated", { type: "campaign", id: input.id }, { target: name, detail: `${input.start} → ${input.end}`, before: { name: before.name } });
      return input.id;
    }
    const [row] = await tx.insert(StudioCampaigns).values({ ...values, createdBy: v.constituentId }).returning({ id: StudioCampaigns.id });
    await auditStudio(tx, caller, "studio.campaign_created", { type: "campaign", id: row.id }, { target: name, detail: `${input.start} → ${input.end}` });
    return row.id;
  });
}

/** Deleting a campaign untags its work; the work itself stays. */
export async function deleteCampaign(v: Viewer, caller: Caller, id: string): Promise<void> {
  if (!hasStudioRole(v.subject, StudioRoles.COMMS_LEAD)) throw new ApiError("Only the comms lead deletes a campaign", 403);
  await dbClient.db.transaction(async (tx) => {
    const [c] = await tx.delete(StudioCampaigns).where(eq(StudioCampaigns.id, id)).returning();
    if (!c) return;
    await auditStudio(tx, caller, "studio.campaign_deleted", { type: "campaign", id }, { target: c.name });
  });
}

/** Tags (or untags, with null) a design, video, post or request. Campaigns are named on screen, so this takes the name. */
export async function setCampaign(v: Viewer, caller: Caller, kind: WorkKind | "request", id: string, campaign: string | null): Promise<void> {
  let cid: string | null = null;
  if (campaign) {
    const [c] = await dbClient.db.select({ id: StudioCampaigns.id }).from(StudioCampaigns).where(sql`lower(${StudioCampaigns.name}) = lower(${campaign.trim()})`);
    if (!c) throw new ApiError("That campaign doesn't exist", 422, "CAMPAIGN_NOT_FOUND");
    cid = c.id;
  }
  if (kind === "request") {
    const r = await requireVisible(v, id);
    if (r.requesterId !== v.constituentId && r.assigneeId !== v.constituentId && !canAssign(v.subject)) throw new ApiError("You can't change this", 403);
    await dbClient.db.transaction(async (tx) => {
      await tx.update(StudioDesignRequests).set({ campaignId: cid, updatedAt: new Date() }).where(eq(StudioDesignRequests.id, id));
      await auditStudio(tx, caller, "studio.campaign_set", { type: "design_request", id }, { target: r.title, detail: campaign ?? "no campaign" });
    });
    return;
  }
  if (!canMakeWork(v.subject)) throw new ApiError("You can't change this", 403);
  const exists = workTarget(kind).exists;
  if (exists && !(await exists(id))) throw notFound(kind === "post" ? "Post" : kind === "video" ? "Video" : "Design");
  await dbClient.db.transaction(async (tx) => {
    if (cid) {
      await tx
        .insert(StudioCampaignLinks)
        .values({ kind, refId: id, campaignId: cid, setBy: v.constituentId })
        .onConflictDoUpdate({ target: [StudioCampaignLinks.kind, StudioCampaignLinks.refId], set: { campaignId: cid, setBy: v.constituentId, setAt: new Date() } });
    } else {
      await tx.delete(StudioCampaignLinks).where(and(eq(StudioCampaignLinks.kind, kind), eq(StudioCampaignLinks.refId, id)));
    }
    await auditStudio(tx, caller, "studio.campaign_set", { type: kind, id }, { target: `${kind} ${id}`, detail: campaign ?? "no campaign" });
  });
}
