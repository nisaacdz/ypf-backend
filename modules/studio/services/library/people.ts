/**
 * The consent register: people, what they agreed to, renewals, signing on a device and
 * withdrawal. Consent is recorded per person and linked to faces by a human. Withdrawal
 * keeps the record, recomputes every asset the person is in and tells Publishing (event
 * `studio.consent.withdrawn`) in the same transaction.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor, publishEvent, type DbOrTx } from "@/modules/core/public";
import { Constituents } from "@/db/schema/core";
import { StudioAssets, StudioConsentPeople, StudioConsents, StudioFaceRegions, type StudioScopeName } from "../../db/schema";
import { SCOPES } from "../../domain/consent";
import { StudioPermissions as P } from "../../policies";
import { StudioEvents } from "../events";
import { livePostCount, livePosts, refreshAssetStatuses } from "../consent";
import { readBlob } from "../blobs";
import { accessFor, canSeeMinorEvidence, hasGlobal, readAccessFor, type Viewer } from "./access";
import { auditLib } from "./audit";
import { CONTACT_CONTEXT } from "./assetDto";
import { claimEvidence } from "./evidence";
import { eventFor, eventNames } from "./events";
import { visiblePersonFor, reachablePeople } from "./peopleAccess";
import { oneConsent, peopleDtos, type ConsentPersonDto } from "./peopleDto";

export type Method = "signed_form" | "verbal_witnessed";
const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const today = () => isoDay(Date.now());

const cleanScopes = (scopes: string[]): StudioScopeName[] => {
  const list = [...new Set(scopes)].filter((s): s is StudioScopeName => (SCOPES as readonly string[]).includes(s));
  if (!list.length) throw new ApiError("Choose what they agreed to.", 422);
  return list;
};

function checkValidTo(validTo: string) {
  if (validTo <= today()) throw new ApiError("Choose an end date in the future.", 422);
  if (validTo > isoDay(Date.now() + 5 * 365 * DAY)) throw new ApiError("Consent can be recorded for up to 5 years; ask again after that.", 422);
}

export interface ConsentInput {
  scopes: string[];
  validTo: string;
  method: Method;
  evidenceId: string | null;
  witness: string | null;
}

async function evidenceFor(tx: DbOrTx, v: Viewer, i: Pick<ConsentInput, "method" | "evidenceId" | "witness">) {
  if (i.method === "signed_form") {
    if (!i.evidenceId) throw new ApiError("Attach the signed form.", 422);
    return claimEvidence(tx, v.constituentId, i.evidenceId);
  }
  if (!i.witness?.trim()) throw new ApiError("Name a witness for verbal consent.", 422);
  return null;
}

/** Inserts a person and their first consent. Exposed for uploads and signing. */
export async function insertPersonWithConsent(
  tx: DbOrTx,
  by: string | null,
  p: { name: string; isMinor: boolean; guardian: string | null; isGroupSheet?: boolean; contact?: string | null },
  c: { scopes: StudioScopeName[]; validFrom?: string; validTo: string; method: "signed_form" | "verbal_witnessed" | "event_sheet"; evidenceBlobId: string | null; evidenceNote?: string | null; witness: string | null; signSheetId?: string | null },
): Promise<string> {
  const [person] = await tx
    .insert(StudioConsentPeople)
    .values({ displayName: p.name.trim(), isMinor: p.isMinor, guardianName: p.isMinor ? p.guardian?.trim() || null : null, isGroupSheet: p.isGroupSheet ?? false, contactEncrypted: p.contact ? await getFieldEncryptor().encrypt(p.contact, CONTACT_CONTEXT) : null, createdBy: by })
    .returning({ id: StudioConsentPeople.id });
  await tx.insert(StudioConsents).values({ personId: person.id, scopes: c.scopes, validFrom: c.validFrom ?? today(), validTo: c.validTo, method: c.method, evidenceBlobId: c.evidenceBlobId, evidenceNote: c.evidenceNote ?? null, witness: c.witness?.trim() || null, recordedBy: by, signSheetId: c.signSheetId ?? null });
  return person.id;
}

export interface AddPersonInput extends ConsentInput {
  name: string;
  isMinor: boolean;
  guardian: string | null;
}

export async function addPerson(v: Viewer, i: AddPersonInput): Promise<string> {
  accessFor(v, P.CONSENT_EDIT);
  if (i.name.trim().length < 2) throw new ApiError("Add their name.", 422);
  if (i.isMinor && !i.guardian?.trim()) throw new ApiError("Children need a parent or guardian's consent: add their name.", 422);
  const scopes = cleanScopes(i.scopes);
  checkValidTo(i.validTo);
  return dbClient.db.transaction(async (tx) => {
    const evidenceBlobId = await evidenceFor(tx, v, i);
    const id = await insertPersonWithConsent(tx, v.constituentId, { name: i.name, isMinor: i.isMinor, guardian: i.guardian }, { scopes, validTo: i.validTo, method: i.method, evidenceBlobId, witness: i.witness });
    await auditLib(tx, v, "consent.recorded", { type: "studio_consent_person", id }, { scopes, method: i.method, isMinor: i.isMinor, validTo: i.validTo });
    return id;
  });
}

export async function renewConsent(v: Viewer, personId: string, i: ConsentInput): Promise<void> {
  accessFor(v, P.CONSENT_EDIT);
  const scopes = cleanScopes(i.scopes);
  checkValidTo(i.validTo);
  await dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(StudioConsentPeople).where(eq(StudioConsentPeople.id, personId)).limit(1);
    if (!p) throw new ApiError("Not found", 404);
    await visiblePersonFor(v, p.id);
    if (p.isGroupSheet && (i.method !== "signed_form")) throw new ApiError("An event sign-in sheet needs the signed sheet attached.", 422);
    const evidenceBlobId = await evidenceFor(tx, v, i);
    const [c] = await tx.insert(StudioConsents).values({ personId, scopes, validFrom: today(), validTo: i.validTo, method: i.method, evidenceBlobId, witness: i.witness?.trim() || null, recordedBy: v.constituentId }).returning({ id: StudioConsents.id });
    await refreshAssetStatuses(await assetIdsOf(tx, [personId]), tx);
    await auditLib(tx, v, "consent.renewed", { type: "studio_consent_person", id: personId }, { consentId: c.id, scopes, method: i.method, validTo: i.validTo });
  });
}

/** The ids of assets this person's consent or sheet covers. */
export async function assetIdsOf(db: DbOrTx, personIds: string[]): Promise<string[]> {
  if (!personIds.length) return [];
  const viaFaces = await db.select({ id: StudioFaceRegions.assetId }).from(StudioFaceRegions).where(inArray(StudioFaceRegions.consentPersonId, personIds));
  const viaSheet = await db.select({ id: StudioAssets.id }).from(StudioAssets).where(inArray(StudioAssets.groupConsentPersonId, personIds));
  return [...new Set([...viaFaces, ...viaSheet].map((r) => r.id))];
}

export async function listPeople(v: Viewer): Promise<(ConsentPersonDto & { assetCount: number; livePosts: number })[]> {
  const access = readAccessFor(v, P.CONSENT_EDIT);
  const reach = await reachablePeople(v, access);
  const all = (await peopleDtos(v)).filter((p) => !reach || reach.has(p.id));
  if (!all.length) return [];
  const faces = await dbClient.db.select({ p: StudioFaceRegions.consentPersonId, a: StudioFaceRegions.assetId }).from(StudioFaceRegions).where(inArray(StudioFaceRegions.consentPersonId, all.map((p) => p.id)));
  const sheets = await dbClient.db.select({ p: StudioAssets.groupConsentPersonId, a: StudioAssets.id }).from(StudioAssets).where(inArray(StudioAssets.groupConsentPersonId, all.map((p) => p.id)));
  const assets = new Map<string, Set<string>>();
  for (const r of [...faces, ...sheets]) if (r.p) assets.set(r.p, (assets.get(r.p) ?? new Set()).add(r.a));
  return Promise.all(all.map(async (p) => {
    const ids = [...(assets.get(p.id) ?? [])];
    return { ...p, assetCount: ids.length, livePosts: await livePostCount(ids) };
  }));
}

export interface WithdrawResult {
  assets: number;
  posts: { id: string; title: string; status: string }[];
}

/** Withdraws every active consent of a person. Needs the global withdraw permission (checked by the route, with step-up). */
export async function withdrawConsent(v: Viewer, personId: string, reason: string): Promise<WithdrawResult> {
  if (!hasGlobal(v, P.CONSENT_WITHDRAW)) throw new ApiError("The comms lead or safeguarding lead records withdrawals.", 403, "NO_GRANT");
  if (reason.trim().length < 5) throw new ApiError("Record why (for example: 'Parent asked by phone on 22 Nov').", 422);
  const result = await dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(StudioConsentPeople).where(eq(StudioConsentPeople.id, personId)).limit(1);
    if (!p) throw new ApiError("Not found", 404);
    const active = await tx.select().from(StudioConsents).where(and(eq(StudioConsents.personId, personId), isNull(StudioConsents.withdrawnAt)));
    if (!active.length) throw new ApiError("Nothing to withdraw: this person has no active consent.", 409, "ALREADY_WITHDRAWN");
    const now = new Date();
    await tx.update(StudioConsents).set({ withdrawnAt: now, withdrawnBy: v.constituentId, withdrawReason: reason.trim() }).where(and(eq(StudioConsents.personId, personId), isNull(StudioConsents.withdrawnAt)));
    const assetIds = await assetIdsOf(tx, [personId]);
    await refreshAssetStatuses(assetIds, tx);
    const scopes = [...new Set(active.flatMap((c) => c.scopes))];
    await publishEvent(tx, { type: StudioEvents.CONSENT_WITHDRAWN, aggregate: { type: "studio_consent_person", id: personId }, payload: { personId, scopes, withdrawnBy: v.constituentId, reason: reason.trim(), assetIds }, actor: v.actor });
    await auditLib(tx, v, "consent.withdrawn", { type: "studio_consent_person", id: personId }, { scopes, assets: assetIds.length, isMinor: p.isMinor }, reason.trim());
    return assetIds;
  });
  return { assets: result.length, posts: await livePosts(result) };
}

export interface SignInput {
  name: string;
  isMinor: boolean;
  guardian: string | null;
  guardianRelation: string | null;
  scopes: string[];
  phone: string | null;
  eventId: string | null;
}

/** A signature drawn on a device is the evidence. Adults' consent runs 2 years, children's 1 year. */
export async function recordSigned(
  tx: DbOrTx,
  by: string | null,
  i: SignInput,
  signatureBlobId: string,
  note: string,
  witness: string,
  signSheetId: string | null = null,
): Promise<string> {
  if (i.name.trim().length < 2) throw new ApiError("Add their full name.", 422);
  if (i.isMinor && !i.guardian?.trim()) throw new ApiError("A parent or guardian must sign for anyone under 18.", 422);
  const scopes = cleanScopes(i.scopes);
  const guardian = i.isMinor ? `${i.guardian!.trim()}${i.guardianRelation?.trim() ? ` (${i.guardianRelation.trim()})` : ""}` : null;
  return insertPersonWithConsent(
    tx,
    by,
    { name: i.name, isMinor: i.isMinor, guardian, contact: i.phone?.trim() || null },
    { scopes, validTo: isoDay(Date.now() + (i.isMinor ? 365 : 730) * DAY), method: "signed_form", evidenceBlobId: signatureBlobId, evidenceNote: note, witness, signSheetId },
  );
}

/** Consent signed on a phone or tablet by staff or a volunteer at an event. */
export async function signConsent(v: Viewer, i: SignInput & { signatureId: string }): Promise<string> {
  const access = accessFor(v, P.UPLOAD);
  const ev = i.eventId ? (await eventNames([i.eventId])).get(i.eventId) : undefined;
  if (i.eventId && !ev) throw new ApiError("That event isn't in the UMS.", 404);
  if (i.eventId) await eventFor(access, i.eventId);
  return dbClient.db.transaction(async (tx) => {
    const blob = await claimEvidence(tx, v.constituentId, i.signatureId);
    const [who] = await tx.select({ f: Constituents.firstName, l: Constituents.lastName }).from(Constituents).where(eq(Constituents.id, v.constituentId)).limit(1);
    const id = await recordSigned(tx, v.constituentId, i, blob, `Signed on device${ev ? ` at ${ev.name}` : ""} · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`, who ? `${who.f} ${who.l}`.trim() : "Studio staff");
    await auditLib(tx, v, "consent.signed", { type: "studio_consent_person", id }, { scopes: cleanScopes(i.scopes), isMinor: i.isMinor, eventId: ev?.id ?? null });
    return id;
  });
}

/** The evidence file of a consent, or 404. Children's forms: comms lead and safeguarding lead only. */
export async function consentEvidenceFile(v: Viewer, consentId: string) {
  readAccessFor(v, P.CONSENT_EDIT);
  const row = await oneConsent(consentId);
  if (!row || !row.c.evidenceBlobId) throw new ApiError("Not found", 404);
  if (row.minor && !canSeeMinorEvidence(v)) throw new ApiError("Consent forms for children are for the comms lead and the safeguarding lead.", 403, "RESTRICTED");
  await visiblePersonFor(v, row.c.personId);
  const blob = await readBlob(row.c.evidenceBlobId);
  if (!blob) throw new ApiError("Not found", 404);
  // Opening evidence is itself recorded: who, which consent, whether a child's. Never the file or the names.
  await auditLib(dbClient.db, v, "consent.evidence_viewed", { type: "studio_consent", id: consentId }, { minor: row.minor });
  return blob;
}

