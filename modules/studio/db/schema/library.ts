/**
 * YPF Studio schema: library and consent (migration 0066).
 *
 * Photos, video and consent records. Two rules shape it:
 *  · Consent is recorded per person and linked to face regions by a human.
 *    Nothing here is a biometric: a face region is a box on the picture.
 *  · Originals never change. Edits are `asset_versions` rows (an op stack and,
 *    when exported, a file); the original blob is only ever read.
 *
 * Relative imports only (drizzle-kit loads these files directly). UMS events,
 * chapters and projects are plain ids, no foreign keys across schemas.
 */
import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, jsonb, primaryKey, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { StudioBlobs, studio } from "./base";

export type StudioBox = { x: number; y: number; w: number; h: number };
export type StudioScopeName = "internal" | "social" | "website" | "print" | "press";

/** A person in the consent register. Contact details are encrypted; for children the guardian is who consented. */
export const StudioConsentPeople = studio.table(
  "consent_people",
  {
    id: uuid().defaultRandom().primaryKey(),
    displayName: text("display_name").notNull(),
    isMinor: boolean("is_minor").notNull().default(false),
    guardianName: text("guardian_name"),
    /** An event sign-in sheet covering the adults in group photos, not one person. */
    isGroupSheet: boolean("is_group_sheet").notNull().default(false),
    umsMemberId: uuid("ums_member_id"),
    contactEncrypted: text("contact_encrypted"),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("studio_consent_people_minor_sheet", sql`NOT (${t.isMinor} AND ${t.isGroupSheet})`),
    index("idx_studio_consent_people_name").on(t.displayName),
  ],
);

/** One agreement: what they agreed to, until when, and the evidence. Withdrawal sets `withdrawn_at`; nothing is deleted. */
export const StudioConsents = studio.table(
  "consents",
  {
    id: uuid().defaultRandom().primaryKey(),
    personId: uuid("person_id").notNull().references(() => StudioConsentPeople.id, { onDelete: "cascade" }),
    scopes: text().array().$type<StudioScopeName[]>().notNull(),
    validFrom: date("valid_from", { mode: "string" }).notNull(),
    validTo: date("valid_to", { mode: "string" }).notNull(),
    method: text().$type<"signed_form" | "verbal_witnessed" | "event_sheet">().notNull(),
    /** The signed form or signature image. A restricted file class when the person is a child. */
    evidenceBlobId: uuid("evidence_blob_id").references(() => StudioBlobs.id, { onDelete: "restrict" }),
    evidenceNote: text("evidence_note"),
    witness: text(),
    recordedBy: uuid("recorded_by").references(() => Constituents.id, { onDelete: "set null" }),
    signSheetId: uuid("sign_sheet_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawnBy: uuid("withdrawn_by").references(() => Constituents.id, { onDelete: "set null" }),
    withdrawReason: text("withdraw_reason"),
  },
  (t) => [
    check("studio_consents_scopes", sql`cardinality(${t.scopes}) > 0 AND ${t.scopes} <@ ARRAY['internal','social','website','print','press']::text[]`),
    check("studio_consents_method", sql`${t.method} IN ('signed_form','verbal_witnessed','event_sheet')`),
    check("studio_consents_dates", sql`${t.validTo} >= ${t.validFrom}`),
    check("studio_consents_verbal_witness", sql`${t.method} <> 'verbal_witnessed' OR length(btrim(coalesce(${t.witness}, ''))) > 0`),
    check("studio_consents_withdrawn", sql`${t.withdrawnAt} IS NULL OR ${t.withdrawReason} IS NOT NULL`),
    index("idx_studio_consents_person").on(t.personId),
    index("idx_studio_consents_valid_to").on(t.validTo),
  ],
);

/** Link a volunteer photographer opens to send event photos without an account. Only the hash is searched; the token is kept encrypted so staff can copy the link again. */
export const StudioDropLinks = studio.table(
  "drop_links",
  {
    id: uuid().defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull(),
    tokenEncrypted: text("token_encrypted").notNull(),
    eventId: uuid("event_id"),
    label: text().notNull(),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("uq_studio_drop_links_token").on(t.tokenHash)],
);

/** One batch of files from one photographer, with what they said about consent (a claim, not consent). */
export const StudioDropUploads = studio.table(
  "drop_uploads",
  {
    id: uuid().defaultRandom().primaryKey(),
    linkId: uuid("link_id").notNull().references(() => StudioDropLinks.id, { onDelete: "cascade" }),
    uploaderName: text("uploader_name").notNull(),
    contactEncrypted: text("contact_encrypted"),
    consentClaim: text("consent_claim").$type<"signed_forms" | "verbal" | "none">().notNull(),
    minors: boolean().notNull().default(false),
    note: text().notNull().default(""),
    files: integer().notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_studio_drop_uploads_link").on(t.linkId, t.createdAt)],
);

/** Link for people at an event to sign consent on their own phone. */
export const StudioSignSheets = studio.table(
  "sign_sheets",
  {
    id: uuid().defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull(),
    tokenEncrypted: text("token_encrypted").notNull(),
    eventId: uuid("event_id"),
    label: text().notNull(),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    signed: integer().notNull().default(0),
  },
  (t) => [uniqueIndex("uq_studio_sign_sheets_token").on(t.tokenHash)],
);

export const StudioAssets = studio.table(
  "assets",
  {
    id: uuid().defaultRandom().primaryKey(),
    kind: text().$type<"photo" | "video" | "graphic">().notNull(),
    title: text().notNull(),
    blobOriginal: uuid("blob_original").notNull().references(() => StudioBlobs.id, { onDelete: "restrict" }),
    blobPoster: uuid("blob_poster").references(() => StudioBlobs.id, { onDelete: "set null" }),
    mime: text().notNull(),
    bytes: integer().notNull(),
    width: integer(),
    height: integer(),
    durationMs: integer("duration_ms"),
    /** Duplicate detection: the same bytes are one asset. */
    sha256: text().notNull(),
    takenAt: timestamp("taken_at", { withTimezone: true }).defaultNow().notNull(),
    placeText: text("place_text").notNull().default(""),
    credit: text().notNull().default(""),
    creditPersonId: uuid("credit_person_id").references(() => Constituents.id, { onDelete: "set null" }),
    umsEventId: uuid("ums_event_id"),
    chapterId: uuid("chapter_id"),
    projectId: uuid("project_id"),
    /** Cached status for social use, recomputed whenever a face or consent changes. */
    consentStatus: text("consent_status").$type<"clear" | "needs_blur" | "needs_consent" | "not_for_publication">().notNull().default("needs_consent"),
    facesChecked: boolean("faces_checked").notNull().default(false),
    groupConsentPersonId: uuid("group_consent_person_id").references(() => StudioConsentPeople.id, { onDelete: "set null" }),
    /** Older material without forms: not for publication until someone records consent. */
    legacyNoForm: boolean("legacy_no_form").notNull().default(false),
    /** Came in through an upload link and nobody has looked at it yet. */
    unreviewed: boolean().notNull().default(false),
    aiTouched: boolean("ai_touched").notNull().default(false),
    dropUploadId: uuid("drop_upload_id").references(() => StudioDropUploads.id, { onDelete: "set null" }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    uploadedBy: uuid("uploaded_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("studio_assets_kind", sql`${t.kind} IN ('photo','video','graphic')`),
    check("studio_assets_status", sql`${t.consentStatus} IN ('clear','needs_blur','needs_consent','not_for_publication')`),
    check("studio_assets_size", sql`${t.bytes} > 0`),
    uniqueIndex("uq_studio_assets_sha").on(t.sha256),
    index("idx_studio_assets_created").on(t.createdAt),
    index("idx_studio_assets_event").on(t.umsEventId),
    index("idx_studio_assets_chapter").on(t.chapterId),
    index("idx_studio_assets_project").on(t.projectId),
    index("idx_studio_assets_status").on(t.consentStatus),
  ],
);

export const StudioAssetLinks = studio.table(
  "asset_links",
  {
    id: uuid().defaultRandom().primaryKey(),
    assetId: uuid("asset_id").notNull().references(() => StudioAssets.id, { onDelete: "cascade" }),
    kind: text().$type<"programme" | "project" | "chapter" | "campaign">().notNull(),
    refId: uuid("ref_id").notNull(),
  },
  (t) => [check("studio_asset_links_kind", sql`${t.kind} IN ('programme','project','chapter','campaign')`), unique("uq_studio_asset_links").on(t.assetId, t.kind, t.refId)],
);

/** Edit history. `blob_id` is the exported pixels when an edit was exported; the original is never touched. */
export const StudioAssetVersions = studio.table(
  "asset_versions",
  {
    id: uuid().defaultRandom().primaryKey(),
    assetId: uuid("asset_id").notNull().references(() => StudioAssets.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    parentVersionId: uuid("parent_version_id").references((): AnyPgColumn => StudioAssetVersions.id, { onDelete: "set null" }),
    blobId: uuid("blob_id").references(() => StudioBlobs.id, { onDelete: "set null" }),
    opStack: jsonb("op_stack").$type<unknown[]>().notNull().default([]),
    label: text().notNull(),
    /** AI features used (studio.enhance, ...): drives the "AI-edited" badge. */
    ai: text().array().notNull().default(sql`'{}'::text[]`),
    c2pa: boolean().notNull().default(false),
    scopesCleared: text("scopes_cleared").array().notNull().default(sql`'{}'::text[]`),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [unique("uq_studio_asset_versions_seq").on(t.assetId, t.seq)],
);

export const StudioAssetTags = studio.table(
  "asset_tags",
  {
    id: uuid().defaultRandom().primaryKey(),
    assetId: uuid("asset_id").notNull().references(() => StudioAssets.id, { onDelete: "cascade" }),
    tag: text().notNull(),
    source: text().$type<"ai" | "person">().notNull().default("person"),
    confidence: integer().notNull().default(100),
  },
  (t) => [unique("uq_studio_asset_tags").on(t.assetId, t.tag), check("studio_asset_tags_conf", sql`${t.confidence} BETWEEN 0 AND 100`), index("idx_studio_asset_tags_tag").on(t.tag)],
);

/** A box on the picture where a person is. Boxes only: no embeddings, no templates, no recognition. */
export const StudioFaceRegions = studio.table(
  "face_regions",
  {
    id: uuid().defaultRandom().primaryKey(),
    assetId: uuid("asset_id").notNull().references(() => StudioAssets.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").references(() => StudioAssetVersions.id, { onDelete: "cascade" }),
    box: jsonb().$type<StudioBox>().notNull(),
    /** A prompt to check consent, never a decision about age. */
    possibleMinor: boolean("possible_minor").notNull().default(false),
    source: text().$type<"ai" | "person">().notNull().default("person"),
    decision: text().$type<"consented" | "blur" | "not_identifiable" | "undecided">().notNull().default("undecided"),
    consentPersonId: uuid("consent_person_id").references(() => StudioConsentPeople.id, { onDelete: "restrict" }),
    decidedBy: uuid("decided_by").references(() => Constituents.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("studio_face_regions_decision", sql`${t.decision} IN ('consented','blur','not_identifiable','undecided')`),
    check("studio_face_regions_person", sql`(${t.decision} = 'consented') = (${t.consentPersonId} IS NOT NULL)`),
    check("studio_face_regions_decided", sql`${t.decision} = 'undecided' OR ${t.decidedAt} IS NOT NULL`),
    index("idx_studio_face_regions_asset").on(t.assetId),
    index("idx_studio_face_regions_person").on(t.consentPersonId),
  ],
);

export const StudioCollections = studio.table(
  "collections",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    ownerId: uuid("owner_id").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("uq_studio_collections_name").on(sql`lower(${t.name})`)],
);

export const StudioCollectionItems = studio.table(
  "collection_items",
  {
    collectionId: uuid("collection_id").notNull().references(() => StudioCollections.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id").notNull().references(() => StudioAssets.id, { onDelete: "cascade" }),
    addedAt: timestamp("added_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.collectionId, t.assetId] }), index("idx_studio_collection_items_asset").on(t.assetId)],
);

/** Where an asset is used (a design, a video, a post). The creative and publishing areas write it; it drives impact lists and blocks deletion. */
export const StudioAssetUsage = studio.table(
  "asset_usage",
  {
    id: uuid().defaultRandom().primaryKey(),
    assetId: uuid("asset_id").notNull().references(() => StudioAssets.id, { onDelete: "cascade" }),
    usedInKind: text("used_in_kind").$type<"design" | "video" | "post">().notNull(),
    usedInId: text("used_in_id").notNull(),
    title: text().notNull().default(""),
  },
  (t) => [check("studio_asset_usage_kind", sql`${t.usedInKind} IN ('design','video','post')`), unique("uq_studio_asset_usage").on(t.assetId, t.usedInKind, t.usedInId)],
);

/** A generic attachment (a request's reference file). Opened through the row that owns it. */
export const StudioAttachments = studio.table(
  "attachments",
  {
    id: uuid().defaultRandom().primaryKey(),
    blobId: uuid("blob_id").notNull().references(() => StudioBlobs.id, { onDelete: "restrict" }),
    fileName: text("file_name").notNull(),
    uploadedBy: uuid("uploaded_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_studio_attachments_uploader").on(t.uploadedBy)],
);
