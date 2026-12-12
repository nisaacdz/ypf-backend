/**
 * The brand kit: one active version at a time, every change kept as a new version.
 * The comms lead changes it directly (with a reason and their approval PIN); designers propose
 * and the lead decides, never on their own proposal. A proposal applies only if the kit hasn't
 * changed since it was written.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type DbOrTx } from "@/modules/core/public";
import { StudioBrandKits, StudioBrandProposals } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "./access";
import { BrandKitBody, type BrandKitT } from "./validate";

export interface BrandProposalDto {
  id: string;
  kit: BrandKitT;
  base: BrandKitT;
  reason: string;
  by: string;
  at: string;
  status: "PENDING" | "APPROVED" | "DECLINED" | "WITHDRAWN" | "OUTDATED";
  decidedBy: string | null;
  decidedAt: string | null;
  comment: string | null;
}

type KitRow = typeof StudioBrandKits.$inferSelect;
const toKit = (r: Pick<KitRow, "colors" | "fonts" | "tone" | "bannedTerms">): BrandKitT => ({ colors: r.colors, fonts: r.fonts, tone: r.tone, banned: r.bannedTerms });

/** Written the way the screens show it: what is added, removed or reworded. */
export function brandChanges(from: BrandKitT, to: BrandKitT): string[] {
  const out: string[] = [];
  const hexes = (k: BrandKitT) => new Map(k.colors.map((c) => [c.hex.toLowerCase(), c.name]));
  const a = hexes(from);
  const b = hexes(to);
  for (const [hex, name] of b) if (!a.has(hex)) out.push(`Add colour ${name} (${hex})`);
  for (const [hex, name] of a) if (!b.has(hex)) out.push(`Remove colour ${name} (${hex})`);
  for (const [hex, name] of b) if (a.has(hex) && a.get(hex) !== name) out.push(`Rename ${a.get(hex)} to ${name}`);
  for (const f of to.fonts) {
    const was = from.fonts.find((x) => x.role === f.role);
    if (was && was.family !== f.family) out.push(`${f.role} font: ${was.family} → ${f.family}`);
  }
  if (from.tone.trim() !== to.tone.trim()) out.push("Rewrite the tone of voice");
  const words = (k: BrandKitT) => new Set(k.banned.map((w) => w.trim().toLowerCase()).filter(Boolean));
  const wa = words(from);
  const wb = words(to);
  const added = [...wb].filter((w) => !wa.has(w));
  const removed = [...wa].filter((w) => !wb.has(w));
  if (added.length) out.push(`Avoid ${added.map((w) => `"${w}"`).join(", ")}`);
  if (removed.length) out.push(`Allow ${removed.map((w) => `"${w}"`).join(", ")} again`);
  return out;
}

function clean(input: unknown): BrandKitT {
  const r = BrandKitBody.safeParse(input);
  if (!r.success) throw new ApiError(r.error.issues[0]?.message ?? "That brand kit isn't valid", 422, "INVALID_KIT");
  const k = r.data;
  if (new Set(k.colors.map((c) => c.hex.toLowerCase())).size !== k.colors.length) throw new ApiError("Each colour can only be in the kit once", 422);
  return {
    colors: k.colors.map((c) => ({ name: c.name, hex: c.hex.toLowerCase() })),
    fonts: k.fonts.map((f) => ({ role: f.role, family: f.family })),
    tone: k.tone,
    banned: [...new Set(k.banned.map((b) => b.trim()).filter(Boolean))],
  };
}

export async function activeKitRow(db: DbOrTx = dbClient.db): Promise<KitRow> {
  const [row] = await db.select().from(StudioBrandKits).where(eq(StudioBrandKits.active, true)).limit(1);
  if (!row) throw new ApiError("The brand kit isn't set up yet.", 500, "NO_BRAND_KIT");
  return row;
}
export const getBrandKit = async (): Promise<BrandKitT> => toKit(await activeKitRow());

/** Marks waiting proposals that were written against an older kit as outdated. */
async function outdateProposals(tx: DbOrTx, version: number): Promise<void> {
  const open = await tx.select({ id: StudioBrandProposals.id, v: StudioBrandProposals.baseVersion }).from(StudioBrandProposals).where(eq(StudioBrandProposals.status, "PENDING"));
  const stale = open.filter((p) => p.v !== version).map((p) => p.id);
  if (stale.length) await tx.update(StudioBrandProposals).set({ status: "OUTDATED" }).where(inArray(StudioBrandProposals.id, stale));
}

async function publishKit(tx: DbOrTx, kit: BrandKitT, reason: string, by: string): Promise<number> {
  const cur = await activeKitRow(tx);
  await tx.update(StudioBrandKits).set({ active: false }).where(eq(StudioBrandKits.id, cur.id));
  const version = cur.version + 1;
  await tx.insert(StudioBrandKits).values({ version, colors: kit.colors, fonts: kit.fonts, tone: kit.tone, bannedTerms: kit.banned, active: true, reason, createdBy: by });
  await outdateProposals(tx, version);
  return version;
}

export async function saveBrandKit(c: Caller, input: unknown, reason: string): Promise<void> {
  c.need(P.BRAND_MANAGE);
  if (reason.trim().length < 5) throw new ApiError("Say why the brand kit is changing", 422);
  const next = clean(input);
  await dbClient.db.transaction(async (tx) => {
    const cur = toKit(await activeKitRow(tx));
    const changes = brandChanges(cur, next);
    if (!changes.length) throw new ApiError("Nothing changed", 422);
    c.confirmWithPin();
    const version = await publishKit(tx, next, reason.trim(), c.userId);
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "brand_kit.changed", resource: { type: "brand_kit", id: String(version) }, before: cur, after: next, metadata: { changes }, reason: reason.trim(), request: c.request });
  });
}

const toProposal = (r: typeof StudioBrandProposals.$inferSelect): BrandProposalDto => ({
  id: r.id,
  kit: r.kit as unknown as BrandKitT,
  base: r.base as unknown as BrandKitT,
  reason: r.reason,
  by: r.proposedBy,
  at: r.createdAt.toISOString(),
  status: r.status as BrandProposalDto["status"],
  decidedBy: r.decidedBy,
  decidedAt: r.decidedAt?.toISOString() ?? null,
  comment: r.comment,
});

export async function proposeBrandKit(c: Caller, input: unknown, reason: string): Promise<BrandProposalDto> {
  c.need(P.BRAND_DRAFT);
  if (reason.trim().length < 5) throw new ApiError("Say why the brand kit should change", 422);
  const next = clean(input);
  return dbClient.db.transaction(async (tx) => {
    const cur = await activeKitRow(tx);
    const changes = brandChanges(toKit(cur), next);
    if (!changes.length) throw new ApiError("Nothing changed", 422);
    // One open proposal each: a new one replaces your last.
    await tx.update(StudioBrandProposals).set({ status: "WITHDRAWN" }).where(and(eq(StudioBrandProposals.proposedBy, c.userId), eq(StudioBrandProposals.status, "PENDING")));
    const [row] = await tx.insert(StudioBrandProposals).values({ kit: next, base: toKit(cur), baseVersion: cur.version, reason: reason.trim(), proposedBy: c.userId }).returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "brand_kit.proposed", resource: { type: "brand_proposal", id: row.id }, metadata: { changes }, reason: reason.trim(), request: c.request });
    return toProposal(row);
  });
}

/** The lead sees everyone's proposals; designers see their own. */
export async function listBrandProposals(c: Caller): Promise<BrandProposalDto[]> {
  const lead = c.can(P.BRAND_MANAGE) || c.oversight;
  if (!lead && !c.can(P.BRAND_DRAFT)) return [];
  // A proposal written against an older kit can no longer be applied.
  await outdateProposals(dbClient.db, (await activeKitRow()).version);
  const rows = await dbClient.db
    .select()
    .from(StudioBrandProposals)
    .where(lead ? undefined : eq(StudioBrandProposals.proposedBy, c.userId))
    .orderBy(desc(StudioBrandProposals.createdAt))
    .limit(20);
  return rows.map(toProposal);
}

export async function decideBrandProposal(c: Caller, id: string, approve: boolean, comment: string): Promise<void> {
  await dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(StudioBrandProposals).where(eq(StudioBrandProposals.id, id)).for("update");
    if (!p) throw new ApiError("Not found", 404);
    c.need(P.BRAND_MANAGE, { resource: { createdBy: p.proposedBy } });
    if (p.status !== "PENDING") throw new ApiError("This proposal has already been decided", 409, "ALREADY_DECIDED");
    const cur = await activeKitRow(tx);
    if (approve && cur.version !== p.baseVersion) {
      await tx.update(StudioBrandProposals).set({ status: "OUTDATED" }).where(eq(StudioBrandProposals.id, id));
      throw new ApiError("The brand kit has changed since this was proposed. Ask for a fresh proposal.", 409, "STALE");
    }
    if (!approve && comment.trim().length < 5) throw new ApiError("Say why you're declining", 422);
    c.confirmWithPin();
    await tx.update(StudioBrandProposals).set({ status: approve ? "APPROVED" : "DECLINED", decidedBy: c.userId, decidedAt: new Date(), comment: comment.trim() || null }).where(eq(StudioBrandProposals.id, id));
    const changes = brandChanges(p.base as unknown as BrandKitT, p.kit as unknown as BrandKitT);
    if (approve) await publishKit(tx, p.kit as unknown as BrandKitT, `Proposal by ${p.proposedBy}: ${p.reason}`, c.userId);
    await recordAuditEvent(tx, {
      actor: c.actor,
      module: "studio",
      action: approve ? "brand_kit.proposal_approved" : "brand_kit.proposal_declined",
      resource: { type: "brand_proposal", id },
      metadata: { proposedBy: p.proposedBy, changes },
      reason: comment.trim() || undefined,
      request: c.request,
    });
  });
}

export async function withdrawBrandProposal(c: Caller, id: string): Promise<void> {
  await dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(StudioBrandProposals).where(and(eq(StudioBrandProposals.id, id), eq(StudioBrandProposals.proposedBy, c.userId))).for("update");
    if (!p) throw new ApiError("Not found", 404);
    if (p.status !== "PENDING") throw new ApiError("Only a waiting proposal can be withdrawn", 409);
    await tx.update(StudioBrandProposals).set({ status: "WITHDRAWN" }).where(eq(StudioBrandProposals.id, id));
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "brand_kit.proposal_withdrawn", resource: { type: "brand_proposal", id }, request: c.request });
  });
}
