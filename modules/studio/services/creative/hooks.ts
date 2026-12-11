/**
 * Seams to the other Studio areas. They are plain functions registered at start-up, so this
 * area never imports another area's tables or services.
 *
 *  · Library registers `registerAssetFacts` (what a design needs to know about the photos in it)
 *    and `registerAssetScope` (volunteers see only work whose photos are in their chapter or project).
 *  · Publishing registers `registerLiveUseGuard` (a design or video in a scheduled or published
 *    post can't be deleted) and `registerEditListener` (an edit to something an approved post
 *    uses sends that post back to review).
 *
 * Everything is optional: without a registration the checks that need it say so instead of guessing.
 */
export interface AssetFacts {
  id: string;
  title: string;
  kind: "photo" | "video" | "graphic";
  durationS?: number | null;
  /** clear / needs_blur / needs_consent / not_for_publication, as the library computes it. */
  consentStatus?: string;
  /** A face that might be under 18 shows in it. */
  possibleMinor?: boolean;
  event?: { name: string; place: string; programme: string } | null;
}

type AssetFactsFn = (ids: string[]) => Promise<AssetFacts[]>;
type AssetScopeFn = (v: { constituentId: string }, ids: string[]) => Promise<boolean>;
type LiveUseFn = (kind: "design" | "video", id: string) => Promise<boolean>;
export interface EditEvent { kind: "design" | "video"; id: string; hash: string; previousHash: string; by: string; title: string }
type EditListener = (e: EditEvent) => Promise<void>;

let assetFacts: AssetFactsFn | null = null;
let assetScope: AssetScopeFn | null = null;
const liveGuards: LiveUseFn[] = [];
const editListeners = new Map<string, EditListener>();

export const registerAssetFacts = (fn: AssetFactsFn) => void (assetFacts = fn);
export const registerAssetScope = (fn: AssetScopeFn) => void (assetScope = fn);
export const registerLiveUseGuard = (fn: LiveUseFn) => void liveGuards.push(fn);
/** Keyed, so loading a module twice doesn't double-register. */
export const registerEditListener = (key: string, fn: EditListener) => void editListeners.set(key, fn);

export const hasAssetFacts = () => assetFacts !== null;
export async function factsFor(ids: string[]): Promise<AssetFacts[] | null> {
  return assetFacts && ids.length ? assetFacts(ids) : assetFacts ? [] : null;
}
/** Whether a volunteer may see work using these photos; without a library hook only their own work. */
export async function assetsInScope(constituentId: string, ids: string[]): Promise<boolean> {
  return assetScope && ids.length ? assetScope({ constituentId }, ids) : false;
}
export async function isInLivePost(kind: "design" | "video", id: string): Promise<boolean> {
  for (const g of liveGuards) if (await g(kind, id)) return true;
  return false;
}
export async function announceEdit(e: EditEvent): Promise<void> {
  for (const fn of editListeners.values()) await fn(e);
}
