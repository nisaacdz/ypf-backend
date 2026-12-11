/**
 * What Creative and Publishing tell Work about their records, without Work importing them.
 *
 * Each area registers, when its module loads, for the kinds it owns:
 *   registerWorkTarget("design" | "video" | "post", {
 *     exists(id)                 is there such a record (used before linking it to a request or a campaign)
 *     load(ids, viewer)          the records in the shape their screens use (a campaign page lists them),
 *                                already limited to what the viewer may see
 *   })
 * Both are optional: with no `exists`, an id is taken as given; with no `load`, a campaign page lists none
 * of that kind (nothing is invented).
 */
import type { Viewer } from "./access";

export type WorkKind = "design" | "video" | "post";

export interface WorkTarget {
  exists?(id: string): Promise<boolean>;
  load?(ids: string[], viewer: Viewer): Promise<unknown[]>;
}

const targets = new Map<WorkKind, WorkTarget>();

/** Keyed by kind, so loading a module twice (tests, hot reload) just replaces it. */
export const registerWorkTarget = (kind: WorkKind, target: WorkTarget) => void targets.set(kind, target);
export const workTarget = (kind: WorkKind): WorkTarget => targets.get(kind) ?? {};
