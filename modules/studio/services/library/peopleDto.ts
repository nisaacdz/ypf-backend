/** The consent register as the app shows it, with children's details held back from people who don't need them. */
import { asc, desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioConsentPeople, StudioConsents, type StudioScopeName } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { canSeeMinorEvidence, hasGlobal, isOversightViewer, type Viewer } from "./access";

export interface ConsentDto {
  id: string;
  scopes: StudioScopeName[];
  validFrom: string;
  validTo: string;
  method: "signed_form" | "verbal_witnessed" | "event_sheet";
  /** A label, never the file itself. Hidden for children unless you're the comms or safeguarding lead. */
  evidence: string | null;
  evidenceUrl: string | null;
  witness: string | null;
  recordedBy: string;
  withdrawnAt: string | null;
  withdrawnBy: string | null;
  withdrawReason: string | null;
}
export interface ConsentPersonDto {
  id: string;
  name: string;
  isMinor: boolean;
  guardian: string | null;
  isGroupSheet: boolean;
  consents: ConsentDto[];
}

export const GROUP_SHEET_NAME = "Event participants";

/** Who may read the consent register: staff who record consent. Others (volunteers) see names of adults and status only. */
export const canReadRegister = (v: Viewer): boolean => hasGlobal(v, P.CONSENT_EDIT) || isOversightViewer(v);

export async function peopleDtos(v: Viewer, ids?: string[]): Promise<ConsentPersonDto[]> {
  if (ids && ids.length === 0) return [];
  const rows = await dbClient.db
    .select()
    .from(StudioConsentPeople)
    .where(ids ? inArray(StudioConsentPeople.id, ids) : undefined)
    .orderBy(desc(StudioConsentPeople.createdAt));
  const consents = rows.length
    ? await dbClient.db
        .select()
        .from(StudioConsents)
        .where(ids ? inArray(StudioConsents.personId, ids) : undefined)
        .orderBy(asc(StudioConsents.createdAt))
    : [];
  const staff = canReadRegister(v);
  const evidenceOk = canSeeMinorEvidence(v);
  const byPerson = new Map<string, ConsentDto[]>();
  const minor = new Map(rows.map((p) => [p.id, p.isMinor]));
  for (const c of consents) {
    const hide = minor.get(c.personId) && !evidenceOk;
    const hasFile = !!c.evidenceBlobId;
    const dto: ConsentDto = {
      id: c.id,
      scopes: c.scopes,
      validFrom: c.validFrom,
      validTo: c.validTo,
      method: c.method,
      evidence: hide ? null : (c.evidenceNote ?? (hasFile ? "Signed form on file" : null)),
      evidenceUrl: !hide && hasFile ? `/library/consents/${c.id}/evidence` : null,
      witness: c.witness,
      recordedBy: c.recordedBy ?? "system",
      withdrawnAt: c.withdrawnAt?.toISOString() ?? null,
      withdrawnBy: c.withdrawnBy,
      withdrawReason: c.withdrawReason,
    };
    byPerson.set(c.personId, [...(byPerson.get(c.personId) ?? []), dto]);
  }
  return rows.map((p) => ({
    id: p.id,
    name: p.isMinor && !staff ? "Child participant" : p.isGroupSheet ? p.displayName || GROUP_SHEET_NAME : p.displayName,
    isMinor: p.isMinor,
    guardian: staff ? p.guardianName : null,
    isGroupSheet: p.isGroupSheet,
    consents: staff ? (byPerson.get(p.id) ?? []) : [],
  }));
}

export async function oneConsent(id: string) {
  const [row] = await dbClient.db.select({ c: StudioConsents, minor: StudioConsentPeople.isMinor }).from(StudioConsents).innerJoin(StudioConsentPeople, eq(StudioConsentPeople.id, StudioConsents.personId)).where(eq(StudioConsents.id, id)).limit(1);
  return row ?? null;
}
