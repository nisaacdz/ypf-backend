/**
 * What the library adds to the shared inbox: the "needs you" list (consent decisions) and
 * notifications (new files from an upload link, withdrawals, consents about to expire).
 * Nothing here carries a child's name or any consent evidence.
 */
import { and, count, eq, gt, gte, isNotNull, isNull, lte, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { loadSubject } from "@/modules/core/public";
import { StudioAssets, StudioConsents, StudioDropLinks, StudioDropUploads } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { registerNoteSource, registerTaskSource, type StudioNote, type StudioTaskItem } from "../sources";
import { holdsRole } from "./access";

const DAY = 86_400_000;

async function isConsentLead(constituentId: string): Promise<boolean> {
  return holdsRole({ subject: await loadSubject(constituentId) }, StudioRoles.COMMS_LEAD, StudioRoles.SAFEGUARDING);
}

export async function consentTasks(constituentId: string): Promise<StudioTaskItem[]> {
  if (!(await isConsentLead(constituentId))) return [];
  const [row] = await dbClient.db.select({ n: count() }).from(StudioAssets).where(and(eq(StudioAssets.consentStatus, "needs_consent"), isNull(StudioAssets.archivedAt)));
  if (!row.n) return [];
  return [{ id: "consent", kind: "CONSENT", title: `${row.n} photos and videos need consent decisions`, detail: "Faces without recorded consent can't be published", href: "/library?consent=needs_consent", at: new Date().toISOString() }];
}

export async function libraryNotes(constituentId: string, since: Date): Promise<StudioNote[]> {
  const out: StudioNote[] = [];
  const drops = await dbClient.db
    .select({ id: StudioDropUploads.id, name: StudioDropUploads.uploaderName, files: StudioDropUploads.files, claim: StudioDropUploads.consentClaim, minors: StudioDropUploads.minors, at: StudioDropUploads.createdAt, label: StudioDropLinks.label })
    .from(StudioDropUploads)
    .innerJoin(StudioDropLinks, eq(StudioDropLinks.id, StudioDropUploads.linkId))
    .where(and(eq(StudioDropLinks.createdBy, constituentId), gt(StudioDropUploads.createdAt, since), gt(StudioDropUploads.files, 0)));
  for (const d of drops) {
    const claim = d.claim === "signed_forms" ? "on signed forms (collect them)" : d.claim === "verbal" ? "given out loud" : "not collected";
    out.push({ id: `drop-${d.id}`, at: d.at.toISOString(), title: `${d.files} new from ${d.name}`, body: `${d.label}: consent ${claim}${d.minors ? " · includes children" : ""}`, href: "/library?consent=needs_consent", tone: d.claim === "none" || d.minors ? "warn" : "info" });
  }

  if (await isConsentLead(constituentId)) {
    const withdrawn = await dbClient.db.select({ id: StudioConsents.id, at: StudioConsents.withdrawnAt }).from(StudioConsents).where(and(isNotNull(StudioConsents.withdrawnAt), gt(StudioConsents.withdrawnAt, since)));
    for (const w of withdrawn) out.push({ id: `wd-${w.id}`, at: w.at!.toISOString(), title: "Consent withdrawn", body: "Open the consent register to see what must come down", href: "/consent", tone: "bad" });
  }

  // Consent running out in the next 30 days: the leads, and whoever recorded it.
  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
  const lead = await isConsentLead(constituentId);
  const expiring = await dbClient.db
    .select({ n: count() })
    .from(StudioConsents)
    .where(and(isNull(StudioConsents.withdrawnAt), gte(StudioConsents.validTo, today), lte(StudioConsents.validTo, soon), lead ? undefined : or(eq(StudioConsents.recordedBy, constituentId))));
  if (expiring[0].n) out.push({ id: `expiring-${today}`, at: new Date().toISOString(), title: `${expiring[0].n} consent${expiring[0].n === 1 ? "" : "s"} expire within 30 days`, body: "Ask for renewals so those photos stay publishable", href: "/consent", tone: "warn" });
  return out;
}

let registered = false;
export function registerLibrarySources(): void {
  if (registered) return;
  registered = true;
  registerTaskSource("library.consent", (v) => consentTasks(v.constituentId));
  registerNoteSource("library", (v, since) => libraryNotes(v.constituentId, since));
}
