/**
 * YPF Pulse: Postgres schema `pulse`, shared pieces.
 *
 * Relative imports on purpose (drizzle-kit loads these files directly). Every table exported from the
 * Pulse schema files is prefixed `Pulse`, because db/schema/index.ts merges every module's exports into
 * one flat object. References to other modules are plain ids; core.constituents is the one allowed foreign key.
 */
import { pgSchema } from "drizzle-orm/pg-core";

export const pulse = pgSchema("pulse");
