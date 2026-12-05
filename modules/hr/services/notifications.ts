/**
 * YPF People notifications, worked out from the state of things when asked
 * (never out of date, nothing has to remember to send them):
 *
 *  - job changes waiting for the HR Manager (not ones they proposed)
 *  - salary account changes waiting for HR (not their own)
 *  - decisions on job changes you proposed, and approved changes to your job
 *  - the decision on your own salary account change
 *  - documents waiting for HR to check, and the check on yours
 *  - letters waiting for HR, and yours issued or declined
 *  - the decision on your probation
 *
 * Each has a stable key; hr.notification_reads remembers which you've read.
 * No pay or account numbers in the text, only masked numbers.
 */
import { and, desc, eq, gt, inArray, ne, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { BankChanges, EmployeeDocuments, Employees, HrLetters, JobChanges, PeopleNotificationReads, Probations } from "../db/schema";
import type { Viewer } from "./records";

const DAY = 86_400_000;
type Note = { id: string; at: string; title: string; body: string | null; href: string | null; tone: "good" | "warn" | "bad" | "info" };

const KIND: Record<string, string> = { PROMOTION: "promotion", PAY_CHANGE: "pay change", TRANSFER: "transfer", CONTRACT_RENEWAL: "contract renewal" };

async function compute(v: Viewer): Promise<Note[]> {
  const since = new Date(Date.now() - 30 * DAY);
  const uid = v.constituentId;
  const [staff, waitingJobs, waitingBank, decidedJobs, myBank] = await Promise.all([
    dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees),
    v.approveJobChange
      ? dbClient.db.select().from(JobChanges).where(and(eq(JobChanges.status, "PENDING"), ne(JobChanges.requestedBy, uid)))
      : Promise.resolve([]),
    v.manage ? dbClient.db.select().from(BankChanges).where(eq(BankChanges.status, "PENDING")) : Promise.resolve([]),
    dbClient.db
      .select()
      .from(JobChanges)
      .where(
        and(
          ne(JobChanges.status, "PENDING"),
          gt(JobChanges.decidedAt, since),
          v.employeeId ? or(eq(JobChanges.requestedBy, uid), and(eq(JobChanges.employeeId, v.employeeId), eq(JobChanges.status, "APPROVED"))) : eq(JobChanges.requestedBy, uid),
        ),
      )
      .orderBy(desc(JobChanges.decidedAt))
      .limit(50),
    v.employeeId
      ? dbClient.db.select().from(BankChanges).where(and(eq(BankChanges.employeeId, v.employeeId), ne(BankChanges.status, "PENDING"), gt(BankChanges.decidedAt, since)))
      : Promise.resolve([]),
  ]);
  const [docsWaiting, myDocs, lettersWaiting, myLetters, myProbation] = await Promise.all([
    v.manage ? dbClient.db.select().from(EmployeeDocuments).where(and(eq(EmployeeDocuments.status, "PENDING_CHECK"), ne(EmployeeDocuments.uploadedBy, uid))) : Promise.resolve([]),
    v.employeeId
      ? dbClient.db.select().from(EmployeeDocuments).where(and(eq(EmployeeDocuments.employeeId, v.employeeId), ne(EmployeeDocuments.status, "PENDING_CHECK"), ne(EmployeeDocuments.uploadedBy, EmployeeDocuments.checkedBy), gt(EmployeeDocuments.checkedAt, since)))
      : Promise.resolve([]),
    v.manage ? dbClient.db.select().from(HrLetters).where(inArray(HrLetters.status, ["REQUESTED", "DRAFT"])) : Promise.resolve([]),
    v.employeeId ? dbClient.db.select().from(HrLetters).where(and(eq(HrLetters.employeeId, v.employeeId), inArray(HrLetters.status, ["ISSUED", "DECLINED"]), gt(HrLetters.requestedAt, since))) : Promise.resolve([]),
    v.employeeId ? dbClient.db.select().from(Probations).where(and(eq(Probations.employeeId, v.employeeId), gt(Probations.decidedAt, since))) : Promise.resolve([]),
  ]);
  const name = new Map(staff.map((e) => [e.id, e.name]));
  const deciders = [...new Set(decidedJobs.map((j) => j.decidedBy).filter((x): x is string => !!x))];
  const who = deciders.length
    ? new Map((await dbClient.db.select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, deciders))).map((c) => [c.id, `${c.first} ${c.last}`]))
    : new Map<string, string>();
  const notes: Note[] = [];

  for (const j of waitingJobs) {
    if (j.employeeId === v.employeeId) continue;
    notes.push({ id: `jc:${j.id}:wait`, at: j.requestedAt.toISOString(), title: `Job change to approve: ${name.get(j.employeeId) ?? "someone"}`, body: `${KIND[j.type] ?? "change"} from ${j.effectiveDate}`, href: `/employees/${j.employeeId}?tab=history`, tone: "info" });
  }
  for (const c of waitingBank) {
    if (c.employeeId === v.employeeId) continue;
    notes.push({ id: `bc:${c.id}:wait`, at: c.requestedAt.toISOString(), title: `${name.get(c.employeeId) ?? "Someone"} changed their salary account`, body: `${c.provider} ${c.numberMasked}. Check it with them before approving.${c.flags.length ? " Flagged." : ""}`, href: `/employees/${c.employeeId}`, tone: c.flags.length ? "warn" : "info" });
  }
  for (const j of decidedJobs) {
    const ok = j.status === "APPROVED";
    const aboutMe = j.employeeId === v.employeeId && j.requestedBy !== uid;
    notes.push({
      id: `jc:${j.id}:${aboutMe ? "me" : "decided"}`,
      at: j.decidedAt!.toISOString(),
      title: aboutMe ? `Your ${KIND[j.type] ?? "job change"} was approved` : `Job change ${ok ? "approved" : "declined"}: ${name.get(j.employeeId) ?? "someone"}`,
      body: ok ? `From ${j.effectiveDate}${j.decidedBy ? ` · ${who.get(j.decidedBy) ?? "HR"}` : ""}` : (j.comment ?? null),
      href: aboutMe ? "/me" : `/employees/${j.employeeId}?tab=history`,
      tone: ok ? "good" : "bad",
    });
  }
  for (const c of myBank) {
    const ok = c.status === "APPROVED";
    notes.push({ id: `bc:${c.id}:decided`, at: c.decidedAt!.toISOString(), title: `Your salary account change was ${ok ? "approved" : "rejected"}`, body: ok ? `${c.provider} ${c.numberMasked}. Pay goes there after the waiting period.` : c.note, href: "/me", tone: ok ? "good" : "bad" });
  }
  for (const d of docsWaiting) {
    if (d.employeeId === v.employeeId) continue;
    notes.push({ id: `doc:${d.id}:wait`, at: d.uploadedAt.toISOString(), title: `Document to check: ${name.get(d.employeeId) ?? "someone"}`, body: d.name, href: "/documents", tone: "info" });
  }
  for (const d of myDocs) {
    const ok = d.status === "VERIFIED";
    notes.push({ id: `doc:${d.id}:checked`, at: d.checkedAt!.toISOString(), title: ok ? `HR checked your ${d.name}` : `HR asked for another copy of your ${d.name}`, body: ok ? null : d.note, href: "/me?tab=documents", tone: ok ? "good" : "warn" });
  }
  for (const l of lettersWaiting) {
    if (l.employeeId === v.employeeId) continue;
    notes.push({ id: `letter:${l.id}:wait`, at: l.requestedAt.toISOString(), title: `Letter requested: ${name.get(l.employeeId) ?? "someone"}`, body: l.purpose, href: "/letters", tone: "info" });
  }
  for (const l of myLetters) {
    if (l.requestedBy !== uid && l.status !== "ISSUED") continue;
    const ok = l.status === "ISSUED";
    notes.push({ id: `letter:${l.id}:${l.status.toLowerCase()}`, at: (l.issuedAt ?? l.requestedAt).toISOString(), title: ok ? `Your letter is ready${l.number ? ` (${l.number})` : ""}` : "Your letter request was declined", body: ok ? l.purpose : l.note, href: "/me?tab=letters", tone: ok ? "good" : "bad" });
  }
  for (const p of myProbation) {
    const ok = p.outcome === "CONFIRMED";
    notes.push({ id: `prob:${p.id}:decided`, at: p.decidedAt!.toISOString(), title: ok ? "Your appointment is confirmed" : "Your probation has ended", body: ok ? "Your confirmation letter is in your letters." : p.outcomeNote, href: "/me", tone: ok ? "good" : "bad" });
  }
  return notes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
}

export async function listPeopleNotifications(v: Viewer) {
  const notes = await compute(v);
  const read = notes.length
    ? new Set(
        (
          await dbClient.db
            .select({ key: PeopleNotificationReads.key })
            .from(PeopleNotificationReads)
            .where(and(eq(PeopleNotificationReads.constituentId, v.constituentId), inArray(PeopleNotificationReads.key, notes.map((n) => n.id))))
        ).map((r) => r.key),
      )
    : new Set<string>();
  return notes.map((n) => ({ ...n, to: v.constituentId, read: read.has(n.id) }));
}

/** Marks some (or all current) notifications read. */
export async function markPeopleNotificationsRead(v: Viewer, ids?: string[]) {
  const keys = ids?.length ? ids : (await compute(v)).map((n) => n.id);
  if (!keys.length) return;
  await dbClient.db
    .insert(PeopleNotificationReads)
    .values(keys.slice(0, 500).map((key) => ({ constituentId: v.constituentId, key })))
    .onConflictDoNothing();
}
