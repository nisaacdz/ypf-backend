/**
 * YPF Studio schema: creative (brand kit, fonts, templates, designs, videos).
 * Tables are prefixed `Studio`; see base.ts.
 *
 * Library assets used inside a scene or an edit document are plain uuid strings
 * inside the JSON: this area never joins the library's tables.
 */
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, numeric, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { studio, StudioBlobs } from "./base";

export interface KitColor { name: string; hex: string }
export interface KitFont { role: string; family: string }
export type SceneJson = Record<string, unknown>;
export interface VariantJson { format: string; scene: SceneJson[]; pages?: SceneJson[][] }
export interface ChannelCopyJson { platform: string; caption: string; hashtags: string[]; altText: string }
export interface CheckItemJson { level: "pass" | "warn" | "fail"; message: string }

const at = (name: string) => timestamp(name, { withTimezone: true }).defaultNow().notNull();
const person = (name: string) => uuid(name).references(() => Constituents.id, { onDelete: "set null" });

/** Every saved brand kit; exactly one is active. A change makes a new version. */
export const StudioBrandKits = studio.table(
  "brand_kits",
  {
    id: uuid().defaultRandom().primaryKey(),
    version: integer().notNull(),
    colors: jsonb().$type<KitColor[]>().notNull(),
    fonts: jsonb().$type<KitFont[]>().notNull(),
    tone: text().notNull(),
    bannedTerms: text("banned_terms").array().notNull().default(sql`'{}'::text[]`),
    active: boolean().notNull().default(false),
    reason: text().notNull().default(""),
    createdBy: person("created_by"),
    createdAt: at("created_at"),
  },
  (t) => [uniqueIndex("uq_studio_brand_kits_version").on(t.version), uniqueIndex("uq_studio_brand_kits_active").on(t.active).where(sql`${t.active}`)],
);

/** A designer's proposed kit; the comms lead decides (never their own). */
export const StudioBrandProposals = studio.table(
  "brand_proposals",
  {
    id: uuid().defaultRandom().primaryKey(),
    kit: jsonb().$type<Record<string, unknown>>().notNull(),
    base: jsonb().$type<Record<string, unknown>>().notNull(),
    baseVersion: integer("base_version").notNull(),
    reason: text().notNull(),
    proposedBy: uuid("proposed_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    status: text().notNull().default("PENDING"),
    decidedBy: person("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    comment: text(),
    createdAt: at("created_at"),
  },
  (t) => [
    check("studio_brand_proposals_status", sql`${t.status} IN ('PENDING','APPROVED','DECLINED','WITHDRAWN','OUTDATED')`),
    index("idx_studio_brand_proposals_status").on(t.status, t.createdAt),
  ],
);

/** Brand fonts people uploaded (ttf, otf, woff, woff2); the file is a blob. */
export const StudioFonts = studio.table(
  "fonts",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    blobId: uuid("blob_id").notNull().references(() => StudioBlobs.id, { onDelete: "restrict" }),
    createdBy: person("created_by"),
    createdAt: at("created_at"),
  },
  (t) => [uniqueIndex("uq_studio_fonts_name").on(sql`lower(${t.name})`)],
);

/** Pictures and sounds a design or video uses that aren't library media (template artwork, voice-overs). */
export const StudioCreativeMedia = studio.table(
  "creative_media",
  {
    id: uuid().defaultRandom().primaryKey(),
    blobId: uuid("blob_id").notNull().references(() => StudioBlobs.id, { onDelete: "restrict" }),
    kind: text().notNull(),
    uploadedBy: person("uploaded_by"),
    createdAt: at("created_at"),
  },
  (t) => [check("studio_creative_media_kind", sql`${t.kind} IN ('image','audio')`)],
);

export const StudioTemplates = studio.table(
  "templates",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    category: text().notNull(),
    description: text().notNull().default(""),
    /** { portrait, square, landscape }: the elements of each shape. */
    layouts: jsonb().$type<Record<string, SceneJson[]>>().notNull(),
    /** Locked element ids per shape; people can't move or restyle them. */
    locks: jsonb().$type<Record<string, string[]>>().notNull().default({}),
    status: text().notNull().default("draft"),
    version: integer().notNull().default(1),
    createdBy: person("created_by"),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
    publishedBy: person("published_by"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (t) => [check("studio_templates_status", sql`${t.status} IN ('draft','published','retired')`), index("idx_studio_templates_status").on(t.status)],
);

export const StudioDesigns = studio.table(
  "designs",
  {
    id: uuid().defaultRandom().primaryKey(),
    /** A built-in template's id (tpl-recap…), a StudioTemplates id, or null for a blank canvas. */
    templateRef: text("template_ref"),
    title: text().notNull(),
    variants: jsonb().$type<VariantJson[]>().notNull(),
    copy: jsonb().$type<ChannelCopyJson[]>().notNull().default([]),
    campaign: text(),
    /** Work area's request (plain id, no foreign key). */
    requestId: uuid("request_id"),
    /** AI features that touched it (labels and Content Credentials). Set by the server only. */
    aiUsed: text("ai_used").array().notNull().default(sql`'{}'::text[]`),
    aiTouched: boolean("ai_touched").notNull().default(false),
    /** Hash of what a reviewer sees; Publishing compares it with the version that was approved. */
    contentHash: text("content_hash").notNull(),
    ownerId: uuid("owner_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
  },
  (t) => [index("idx_studio_designs_owner").on(t.ownerId), index("idx_studio_designs_updated").on(t.updatedAt), index("idx_studio_designs_request").on(t.requestId)],
);

/** Earlier saved versions, newest kept up to 15 per design. */
export const StudioDesignVersions = studio.table(
  "design_versions",
  {
    id: uuid().defaultRandom().primaryKey(),
    designId: uuid("design_id").notNull().references(() => StudioDesigns.id, { onDelete: "cascade" }),
    title: text().notNull(),
    variants: jsonb().$type<VariantJson[]>().notNull(),
    hash: text().notNull(),
    savedBy: person("saved_by"),
    at: at("at"),
  },
  (t) => [index("idx_studio_design_versions_design").on(t.designId, t.at)],
);

/** Comments pinned to a point on a page of a design. */
export const StudioDesignComments = studio.table(
  "design_comments",
  {
    id: uuid().defaultRandom().primaryKey(),
    designId: uuid("design_id").notNull().references(() => StudioDesigns.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    body: text().notNull(),
    x: numeric({ precision: 6, scale: 2 }).notNull(),
    y: numeric({ precision: 6, scale: 2 }).notNull(),
    format: text().notNull(),
    page: integer().notNull().default(0),
    resolved: boolean().notNull().default(false),
    resolvedBy: person("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: at("created_at"),
  },
  (t) => [index("idx_studio_design_comments_design").on(t.designId, t.createdAt), check("studio_design_comments_body", sql`length(${t.body}) BETWEEN 1 AND 2000`)],
);

/** The result of a brand check, for the exact content it looked at. */
export const StudioBrandChecks = studio.table(
  "brand_checks",
  {
    id: uuid().defaultRandom().primaryKey(),
    subjectKind: text("subject_kind").notNull(),
    subjectId: uuid("subject_id").notNull(),
    subjectHash: text("subject_hash").notNull(),
    results: jsonb().$type<CheckItemJson[]>().notNull(),
    checkedBy: person("checked_by"),
    checkedAt: at("checked_at"),
  },
  (t) => [check("studio_brand_checks_kind", sql`${t.subjectKind} IN ('design','video')`), index("idx_studio_brand_checks_subject").on(t.subjectKind, t.subjectId, t.checkedAt)],
);

export const StudioVideoProjects = studio.table(
  "video_projects",
  {
    id: uuid().defaultRandom().primaryKey(),
    title: text().notNull(),
    /** The edit document: clips, overlays, audio, subtitles, styles (validated before it is stored). */
    doc: jsonb().$type<Record<string, unknown>>().notNull(),
    campaign: text(),
    requestId: uuid("request_id"),
    aiUsed: text("ai_used").array().notNull().default(sql`'{}'::text[]`),
    aiTouched: boolean("ai_touched").notNull().default(false),
    contentHash: text("content_hash").notNull(),
    ownerId: uuid("owner_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
  },
  (t) => [index("idx_studio_video_projects_owner").on(t.ownerId), index("idx_studio_video_projects_updated").on(t.updatedAt), index("idx_studio_video_projects_request").on(t.requestId)],
);

export const StudioVideoTemplates = studio.table(
  "video_templates",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    description: text().notNull().default(""),
    doc: jsonb().$type<Record<string, unknown>>().notNull(),
    createdBy: person("created_by"),
    createdAt: at("created_at"),
  },
);
