/**
 * Design templates people add (the built-in ones ship with the app). A template has a layout per
 * shape and a lock map: locked elements (logo, bands, colours) can't be moved or restyled in designs
 * made from it. Designers' templates start as drafts; only the comms lead publishes, retires or
 * deletes others' templates.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import { StudioCreativeMedia, StudioDesigns, StudioTemplates, type SceneJson } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "./access";
import { loadDesign, visibleTo } from "./designAccess";
import { ORIENTATIONS, orientationOf, type Orientation } from "./formats";
import { assertJsonBudget } from "./json";
import { parseBody, SceneEl } from "./validate";

export interface TemplateDto {
  id: string;
  name: string;
  category: string;
  description: string;
  layouts: Record<Orientation, SceneJson[]>;
  source: "custom";
  status: "draft" | "published" | "retired";
  createdBy: string | null;
  createdAt: string;
}

type Row = typeof StudioTemplates.$inferSelect;
const toDto = (r: Row): TemplateDto => ({
  id: r.id,
  name: r.name,
  category: r.category,
  description: r.description,
  layouts: r.layouts as Record<Orientation, SceneJson[]>,
  source: "custom",
  status: r.status as TemplateDto["status"],
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

const locksOf = (layouts: Record<string, SceneJson[]>): Record<string, string[]> =>
  Object.fromEntries(ORIENTATIONS.map((o) => [o, (layouts[o] ?? []).filter((e) => e.locked === true).map((e) => String(e.id))]));

function needTemplateRights(c: Caller) {
  c.needAny([P.BRAND_MANAGE, P.BRAND_DRAFT]);
  if (c.scoped) throw new ApiError("The comms team adds templates", 403);
}

const Meta = z.object({ name: z.string().trim().min(3, "Give the template a name").max(80), category: z.string().trim().max(40), description: z.string().trim().max(300) });

async function insertTemplate(c: Caller, meta: z.infer<typeof Meta>, layouts: Record<string, SceneJson[]>, how: string): Promise<TemplateDto> {
  for (const o of ORIENTATIONS) parseBody(z.array(SceneEl).max(300), layouts[o]);
  assertJsonBudget(layouts, "The template");
  const lead = c.isLead;
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(StudioTemplates)
      .values({
        name: meta.name,
        category: meta.category || "Custom",
        description: meta.description,
        layouts,
        locks: locksOf(layouts),
        status: lead ? "published" : "draft",
        createdBy: c.userId,
        publishedBy: lead ? c.userId : null,
        publishedAt: lead ? new Date() : null,
      })
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "template.added", resource: { type: "template", id: row.id }, after: { name: row.name, status: row.status }, metadata: { how }, request: c.request });
    return toDto(row);
  });
}

export async function listTemplates(c: Caller): Promise<TemplateDto[]> {
  c.need(P.LIBRARY_READ);
  const rows = await dbClient.db
    .select()
    .from(StudioTemplates)
    .where(c.isLead || c.oversight ? undefined : or(eq(StudioTemplates.status, "published"), and(eq(StudioTemplates.status, "draft"), eq(StudioTemplates.createdBy, c.userId))))
    .orderBy(sql`${StudioTemplates.createdAt} desc`);
  return rows.map(toDto);
}

export async function templateFromDesign(c: Caller, designId: string, input: unknown): Promise<TemplateDto> {
  needTemplateRights(c);
  const body = parseBody(Meta.extend({ lockBrand: z.boolean() }), input);
  const ds = await loadDesign(designId);
  if (!(await visibleTo(c, ds))) throw new ApiError("Design not found", 404);
  const pick = (o: Orientation) => (ds.variants.find((v) => orientationOf(v.format) === o) ?? ds.variants[0]).scene;
  const prep = (scene: SceneJson[]): SceneJson[] =>
    scene.map((e) => {
      const out: SceneJson = { ...e };
      if (e.type === "text" || e.type === "image") out.slot = (e.slot as string | undefined) ?? String(e.id);
      if (body.lockBrand && (e.type === "rect" || e.type === "logo")) out.locked = true;
      // A template never pins a particular library photo.
      if (e.type === "image" && !e.locked && !e.src) out.assetId = null;
      return out;
    });
  const layouts = Object.fromEntries(ORIENTATIONS.map((o) => [o, prep(pick(o))]));
  return insertTemplate(c, body, layouts, `from design ${ds.id}`);
}

const FromImage = Meta.extend({
  images: z.object({ portrait: z.uuid().optional(), square: z.uuid().optional(), landscape: z.uuid().optional() }),
  headline: z.boolean(),
  body: z.boolean(),
  photo: z.boolean(),
  textColor: z.string().regex(/^#[0-9a-f]{6}$/i, "Pick a text colour"),
});

/** A template from artwork made elsewhere (Canva, Illustrator): the image is the locked background, with spaces for words and a photo on top. */
export async function templateFromImage(c: Caller, input: unknown): Promise<TemplateDto> {
  needTemplateRights(c);
  const b = parseBody(FromImage, input);
  const first = b.images.portrait ?? b.images.square ?? b.images.landscape;
  if (!first) throw new ApiError("Upload the template artwork", 422);
  const ids = [...new Set(Object.values(b.images))];
  const found = await dbClient.db.select({ id: StudioCreativeMedia.id, kind: StudioCreativeMedia.kind }).from(StudioCreativeMedia).where(inArray(StudioCreativeMedia.id, ids));
  if (found.length !== ids.length || found.some((f) => f.kind !== "image")) throw new ApiError("Upload the template artwork again", 422);
  const ref = (o: Orientation) => `studio-media:${b.images[o] ?? first}`;
  const layout = (o: Orientation): SceneJson[] => {
    const wide = o === "landscape";
    const els: SceneJson[] = [{ id: "art", type: "image", x: 0, y: 0, w: 100, h: 100, src: ref(o), fit: "cover", locked: true }];
    if (b.photo) els.push({ id: "photo", type: "image", slot: "photo", x: wide ? 52 : 10, y: wide ? 12 : 30, w: wide ? 42 : 80, h: wide ? 76 : 36, assetId: null, radius: 4 });
    if (b.headline) els.push({ id: "title", type: "text", slot: "title", x: 6, y: wide ? 30 : 8, w: wide ? 42 : 88, h: 16, text: "Your headline", font: "display", size: wide ? 4.6 : 7, weight: 700, color: b.textColor, align: wide ? "left" : "center" });
    if (b.body) els.push({ id: "body", type: "text", slot: "body", x: 6, y: wide ? 56 : 70, w: wide ? 42 : 88, h: 12, text: "A line or two about it", font: "body", size: wide ? 2 : 3, color: b.textColor, align: wide ? "left" : "center" });
    return els;
  };
  return insertTemplate(c, b, Object.fromEntries(ORIENTATIONS.map((o) => [o, layout(o)])), "uploaded artwork");
}

async function load(id: string): Promise<Row> {
  const [row] = await dbClient.db.select().from(StudioTemplates).where(eq(StudioTemplates.id, id));
  if (!row) throw new ApiError("Template not found", 404);
  return row;
}

async function setStatus(c: Caller, id: string, from: string[], to: "published" | "retired"): Promise<TemplateDto> {
  c.need(P.BRAND_MANAGE);
  return dbClient.db.transaction(async (tx) => {
    const row = await load(id);
    if (!from.includes(row.status)) throw new ApiError(to === "published" ? "Only a draft or retired template can be published" : "Only a published template can be retired", 409);
    const [next] = await tx
      .update(StudioTemplates)
      .set(to === "published" ? { status: to, publishedBy: c.userId, publishedAt: new Date(), version: row.version + 1, updatedAt: new Date() } : { status: to, updatedAt: new Date() })
      .where(eq(StudioTemplates.id, id))
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: to === "published" ? "template.published" : "template.retired", resource: { type: "template", id }, before: { status: row.status }, after: { status: to }, request: c.request });
    return toDto(next);
  });
}
export const publishTemplate = (c: Caller, id: string) => setStatus(c, id, ["draft", "retired"], "published");
export const retireTemplate = (c: Caller, id: string) => setStatus(c, id, ["published"], "retired");

export async function deleteTemplate(c: Caller, id: string): Promise<void> {
  c.need(P.EDIT);
  const t = (await dbClient.db.select().from(StudioTemplates).where(eq(StudioTemplates.id, id)))[0];
  if (!t) throw new ApiError("Built-in templates can't be deleted", 409, "BUILT_IN");
  if (t.createdBy !== c.userId && !c.isLead) throw new ApiError("Only the person who added it, or the comms lead, can remove it", 403);
  const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(StudioDesigns).where(eq(StudioDesigns.templateRef, id));
  if (n > 0) throw new ApiError(`${n} design${n === 1 ? " uses" : "s use"} this template. Retire it instead so it stops being offered.`, 409, "IN_USE");
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioTemplates).where(eq(StudioTemplates.id, id));
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "template.removed", resource: { type: "template", id }, before: { name: t.name, status: t.status }, request: c.request });
  });
}

/** The locked elements a design made from this template must keep exactly as they are. */
export async function lockedElements(templateRef: string | null, orientation: Orientation): Promise<SceneJson[] | null> {
  if (!templateRef || !/^[0-9a-f-]{36}$/i.test(templateRef)) return null;
  const [t] = await dbClient.db.select().from(StudioTemplates).where(eq(StudioTemplates.id, templateRef));
  if (!t) return null;
  const ids = new Set((t.locks as Record<string, string[]>)[orientation] ?? []);
  return ((t.layouts as Record<string, SceneJson[]>)[orientation] ?? []).filter((e) => ids.has(String(e.id)));
}

export async function templateUsable(c: Caller, ref: string): Promise<boolean> {
  const [t] = await dbClient.db.select().from(StudioTemplates).where(eq(StudioTemplates.id, ref));
  return !!t && (t.status === "published" || c.isLead || (t.status === "draft" && t.createdBy === c.userId));
}
