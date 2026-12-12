/**
 * Consent status for other Studio areas (Publishing, Creative). The rules live in
 * domain/consent.ts; this file loads the rows and applies them.
 *
 *   consentStatusForAssets(assetIds, scope, opts?)  -> { [assetId]: ConsentStatus }
 *   consentVerdicts(assetIds, scope, opts?)         -> { [assetId]: { status, reasons, faces } }
 *   assertPublishable(assetIds, scope, opts?)       -> void, or throws ConsentGateError (409, code CONSENT_GATE)
 *   registerLivePostCounter(fn) / registerLivePostLister(fn)   hooks the Publishing area registers
 *
 * `opts.blurred` maps an asset id to the face ids that are blurred in the version being
 * published; those faces stop counting. There is no override: the gate runs when a post is
 * scheduled and again inside the publish job. An id that isn't in the library is not publishable.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssets, StudioConsentPeople, StudioConsents, StudioFaceRegions } from "../db/schema";
import { computeAssetStatus, todayUtc, type AssetFact, type AssetVerdict, type ConsentScope, type ConsentStatus, type PersonFact } from "../domain/consent";

export { SCOPES } from "../domain/consent";
export type { ConsentScope, ConsentStatus, AssetVerdict } from "../domain/consent";

export interface ConsentOptions {
  blurred?: Record<string, readonly string[]>;
  db?: DbOrTx;
  today?: string;
}

export class ConsentGateError extends ApiError {
  constructor(public readonly problems: { assetId: string; title: string; status: ConsentStatus; reasons: string[] }[]) {
    super(
      `${problems.length === 1 ? "A photo or video isn't" : `${problems.length} photos or videos aren't`} cleared for this use: ${problems
        .slice(0, 3)
        .map((p) => `${p.title} (${p.status.replace(/_/g, " ")})`)
        .join(", ")}${problems.length > 3 ? ", …" : ""}`,
      409,
      "CONSENT_GATE",
    );
    this.name = "ConsentGateError";
  }
}

interface Loaded {
  assets: Map<string, AssetFact & { title: string }>;
  people: Map<string, PersonFact>;
}

/** Loads what the engine needs for these assets (and, when `group` people are linked, theirs). */
export async function loadConsentFacts(assetIds: string[], db: DbOrTx = dbClient.db): Promise<Loaded> {
  const ids = [...new Set(assetIds)];
  const assets = new Map<string, AssetFact & { title: string }>();
  if (!ids.length) return { assets, people: new Map() };
  const rows = await db.select().from(StudioAssets).where(inArray(StudioAssets.id, ids));
  const faces = await db.select().from(StudioFaceRegions).where(and(inArray(StudioFaceRegions.assetId, ids), isNull(StudioFaceRegions.versionId)));
  const personIds = new Set<string>();
  for (const a of rows) {
    if (a.groupConsentPersonId) personIds.add(a.groupConsentPersonId);
    assets.set(a.id, { id: a.id, title: a.title, kind: a.kind, facesChecked: a.facesChecked, groupConsentPersonId: a.groupConsentPersonId, legacyNoForm: a.legacyNoForm, faces: [] });
  }
  for (const f of faces) {
    if (f.consentPersonId) personIds.add(f.consentPersonId);
    assets.get(f.assetId)?.faces.push({ id: f.id, decision: f.decision, personId: f.consentPersonId, possibleMinor: f.possibleMinor, decidedBy: f.decidedBy });
  }
  return { assets, people: await loadPeopleFacts([...personIds], db) };
}

export async function loadPeopleFacts(personIds: string[], db: DbOrTx = dbClient.db): Promise<Map<string, PersonFact>> {
  const people = new Map<string, PersonFact>();
  if (!personIds.length) return people;
  const rows = await db.select().from(StudioConsentPeople).where(inArray(StudioConsentPeople.id, personIds));
  const consents = await db.select().from(StudioConsents).where(inArray(StudioConsents.personId, personIds));
  for (const p of rows) people.set(p.id, { id: p.id, isMinor: p.isMinor, isGroupSheet: p.isGroupSheet, guardianName: p.guardianName, consents: [] });
  for (const c of consents) (people.get(c.personId)?.consents as PersonFact["consents"][number][]).push({ scopes: c.scopes, validFrom: c.validFrom, validTo: c.validTo, withdrawnAt: c.withdrawnAt });
  return people;
}

export async function consentVerdicts(assetIds: string[], scope: ConsentScope, opts: ConsentOptions = {}): Promise<Record<string, AssetVerdict>> {
  const { assets, people } = await loadConsentFacts(assetIds, opts.db);
  const today = opts.today ?? todayUtc();
  const out: Record<string, AssetVerdict> = {};
  for (const id of new Set(assetIds)) {
    const a = assets.get(id);
    out[id] = a
      ? computeAssetStatus(a, people, scope, { blurred: opts.blurred?.[id], today })
      : { status: "not_for_publication", reasons: ["This isn't in the library any more"], faces: [] };
  }
  return out;
}

export async function consentStatusForAssets(assetIds: string[], scope: ConsentScope, opts: ConsentOptions = {}): Promise<Record<string, ConsentStatus>> {
  const verdicts = await consentVerdicts(assetIds, scope, opts);
  return Object.fromEntries(Object.entries(verdicts).map(([id, v]) => [id, v.status]));
}

/** Throws ConsentGateError unless every asset is clear for this use. */
export async function assertPublishable(assetIds: string[], scope: ConsentScope, opts: ConsentOptions = {}): Promise<void> {
  const { assets } = await loadConsentFacts(assetIds, opts.db);
  const verdicts = await consentVerdicts(assetIds, scope, opts);
  const problems = Object.entries(verdicts)
    .filter(([, v]) => v.status !== "clear")
    .map(([assetId, v]) => ({ assetId, title: assets.get(assetId)?.title ?? "Unknown media", status: v.status, reasons: v.reasons }));
  if (problems.length) throw new ConsentGateError(problems);
}

/** Recomputes the cached status (social use) of these assets. Call inside the transaction that changed a face or consent. */
export async function refreshAssetStatuses(assetIds: string[], db: DbOrTx = dbClient.db): Promise<void> {
  const ids = [...new Set(assetIds)];
  if (!ids.length) return;
  const statuses = await consentStatusForAssets(ids, "social", { db });
  for (const [id, status] of Object.entries(statuses)) {
    await db.update(StudioAssets).set({ consentStatus: status, updatedAt: new Date() }).where(and(eq(StudioAssets.id, id)));
  }
}

// ─── Hooks the Publishing area registers (the library never imports it) ─────

type LivePostCounter = (assetIds: string[]) => Promise<number>;
type LivePostLister = (assetIds: string[]) => Promise<{ id: string; title: string; status: string }[]>;
let counter: LivePostCounter = async () => 0;
let lister: LivePostLister = async () => [];

/** Publishing calls this once: how many published/scheduled posts use any of these assets. Until then the register shows 0. */
export const registerLivePostCounter = (fn: LivePostCounter): void => void (counter = fn);
/** Publishing calls this once: the posts (published, scheduled, approved, in review) that use any of these assets, for the withdrawal impact list. */
export const registerLivePostLister = (fn: LivePostLister): void => void (lister = fn);
export const livePostCount = (assetIds: string[]): Promise<number> => (assetIds.length ? counter(assetIds) : Promise.resolve(0));
export const livePosts = (assetIds: string[]): Promise<{ id: string; title: string; status: string }[]> => (assetIds.length ? lister(assetIds) : Promise.resolve([]));
