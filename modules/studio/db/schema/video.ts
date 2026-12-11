/**
 * YPF Studio schema: video pipeline (migration 0071). Transcripts of a video's timeline and the
 * server renders (FFmpeg). Both belong to a video project and go with it when it is deleted.
 */
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, numeric, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { StudioAssets } from "./library";
import { StudioVideoProjects } from "./creative";
import { studio } from "./base";

export interface TranscriptSegmentJson { start: number; end: number; text: string }
export interface TranscriptWordJson { start: number; end: number; text: string }
export type RenderStatus = "queued" | "running" | "done" | "failed" | "cancelled";

/** What the speech model heard on a video's timeline (times are timeline seconds, so they match the subtitles). */
export const StudioTranscripts = studio.table(
  "transcripts",
  {
    id: uuid().defaultRandom().primaryKey(),
    videoId: uuid("video_id").notNull().references(() => StudioVideoProjects.id, { onDelete: "cascade" }),
    language: text().$type<"en" | "tw">().notNull(),
    engine: text().notNull(),
    model: text().notNull(),
    durationS: numeric("duration_s", { precision: 9, scale: 2 }).notNull(),
    text: text().notNull(),
    segments: jsonb().$type<TranscriptSegmentJson[]>().notNull(),
    words: jsonb().$type<TranscriptWordJson[]>().notNull(),
    /** Twi, or a model that doesn't list the language: a person must read it through. */
    reviewNeeded: boolean("review_needed").notNull().default(false),
    /** Hash of the clips it was made from; differs once the cut changes. */
    timelineHash: text("timeline_hash").notNull(),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check("studio_transcripts_language", sql`${t.language} IN ('en','tw')`), index("idx_studio_transcripts_video").on(t.videoId, t.createdAt)],
);

/** One server render of one shape. `doc` is a snapshot of the edit document at the time it was asked for. */
export const StudioRenderJobs = studio.table(
  "render_jobs",
  {
    id: uuid().defaultRandom().primaryKey(),
    videoId: uuid("video_id").notNull().references(() => StudioVideoProjects.id, { onDelete: "cascade" }),
    aspect: text().$type<"9:16" | "1:1" | "16:9">().notNull(),
    quality: text().$type<"720" | "1080">().notNull().default("720"),
    status: text().$type<RenderStatus>().notNull().default("queued"),
    progress: integer().notNull().default(0),
    error: text(),
    title: text().notNull(),
    doc: jsonb().$type<Record<string, unknown>>().notNull(),
    contentHash: text("content_hash").notNull(),
    /** Things the render could not do or did approximately (shown to the person). */
    notes: text().array().notNull().default(sql`'{}'::text[]`),
    durationS: numeric("duration_s", { precision: 9, scale: 2 }),
    outputBytes: integer("output_bytes"),
    outputAssetId: uuid("output_asset_id").references(() => StudioAssets.id, { onDelete: "set null" }),
    aiVoice: boolean("ai_voice").notNull().default(false),
    requestedBy: uuid("requested_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    attempts: integer().notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    check("studio_render_jobs_aspect", sql`${t.aspect} IN ('9:16','1:1','16:9')`),
    check("studio_render_jobs_quality", sql`${t.quality} IN ('720','1080')`),
    check("studio_render_jobs_status", sql`${t.status} IN ('queued','running','done','failed','cancelled')`),
    check("studio_render_jobs_progress", sql`${t.progress} BETWEEN 0 AND 100`),
    index("idx_studio_render_jobs_video").on(t.videoId, t.createdAt),
    index("idx_studio_render_jobs_status").on(t.status, t.createdAt),
    uniqueIndex("uq_studio_render_jobs_active").on(t.videoId, t.aspect).where(sql`${t.status} IN ('queued','running')`),
  ],
);
