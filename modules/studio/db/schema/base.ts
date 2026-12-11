/**
 * YPF Studio: Postgres schema `studio`, shared pieces.
 *
 * Relative imports on purpose (drizzle-kit loads these files directly).
 * Every table exported from the Studio schema files is prefixed `Studio`, because
 * db/schema/index.ts merges every module's exports into one flat object.
 * References to other modules (UMS events, chapters, People employees) are plain ids,
 * with no foreign keys across schemas; core.constituents is the one allowed reference.
 */
import { customType, index, integer, check, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { Constituents } from "../../../../db/schema/core";

export const studio = pgSchema("studio");

export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** A stored file. Opened only through the row that owns it (an asset, a consent form, a request attachment). */
export const StudioBlobs = studio.table(
  "blobs",
  {
    id: uuid().defaultRandom().primaryKey(),
    sha256: text().notNull(),
    mime: text().notNull(),
    bytes: integer().notNull(),
    data: bytea().notNull(),
    uploadedBy: uuid("uploaded_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_studio_blobs_sha").on(t.sha256), check("studio_blobs_bytes", sql`${t.bytes} > 0 AND ${t.bytes} = octet_length(${t.data})`)],
);
