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
 *  - leave waiting for you to decide, and decisions on yours
 *  - your timesheet approved, sent back or adjusted by HR
 *  - flagged clock-ins for managers and HR, and questions about yours
 *  - requests to hire and offers waiting for your step, decisions on your
 *    request to hire, scorecards you owe, new applications (recruiters), and
 *    onboarding or exit tasks that are yours
 *  - payroll waiting for your sign-off, your payslip ready, pay items and
 *    loans waiting for you, and decisions on yours (amounts only on loans
 *    you asked for)
 *  - reviews, kudos, improvement plans, training, welfare, break-glass case
 *    access and surveys (release 5, see growNotes.ts)
 *
 * Each has a stable key; hr.notification_reads remembers which you've read.
 * No pay or account numbers in the text, only masked numbers.
 */
import { and, desc, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { PayItems, PayRuns, Payslips, StaffLoans, BankChanges, ClockEntries, EmployeeDocuments, Employees, HrLetters, Interviews, JobApplications, JobChanges, Jobs, LeaveRequests, Offboardings, Offers, Onboardings, PeopleNotificationReads, Probations, Requisitions, Scorecards, Timesheets } from "../db/schema";
import { leaveType } from "../domain/ghanaLeave";
import { monthLabel } from "../domain/ghanaPay";
import { growNotes } from "./growNotes";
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
  const sinceDay = since.toISOString().slice(0, 10);
  const myReports = v.employeeId ? (await dbClient.db.select({ id: Employees.id, constituentId: Employees.constituentId }).from(Employees).where(eq(Employees.managerId, v.employeeId))).map((e) => e.constituentId).filter((x): x is string => !!x) : [];
  const [leaveWaiting, myLeave, myWeeks, flagged, myClock] = await Promise.all([
    v.employeeId ? dbClient.db.select().from(LeaveRequests).where(and(eq(LeaveRequests.status, "PENDING"), eq(LeaveRequests.approverId, v.employeeId))) : Promise.resolve([]),
    v.employeeId ? dbClient.db.select().from(LeaveRequests).where(and(eq(LeaveRequests.employeeId, v.employeeId), inArray(LeaveRequests.status, ["APPROVED", "REJECTED"]), gt(LeaveRequests.decidedAt, since))) : Promise.resolve([]),
    v.employeeId ? dbClient.db.select().from(Timesheets).where(and(eq(Timesheets.employeeId, v.employeeId), gt(Timesheets.updatedAt, since))) : Promise.resolve([]),
    v.manage || v.attendance || myReports.length
      ? dbClient.db
          .select({ id: ClockEntries.id, constituentId: ClockEntries.constituentId, workDate: ClockEntries.workDate, flags: ClockEntries.flags, review: ClockEntries.review, at: ClockEntries.clockInAt })
          .from(ClockEntries)
          .where(and(gt(ClockEntries.workDate, sinceDay), ne(ClockEntries.constituentId, uid), sql`jsonb_array_length(${ClockEntries.flags}) > 0`, sql`${ClockEntries.review} IS NULL`))
      : Promise.resolve([]),
    dbClient.db.select({ id: ClockEntries.id, workDate: ClockEntries.workDate, review: ClockEntries.review }).from(ClockEntries).where(and(eq(ClockEntries.constituentId, uid), gt(ClockEntries.workDate, sinceDay), sql`${ClockEntries.review}->>'status' = 'QUERIED'`)),
  ]);
  const byLogin = new Map((await dbClient.db.select({ c: Employees.constituentId, name: Employees.name }).from(Employees)).filter((e) => e.c).map((e) => [e.c!, e.name]));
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
  for (const l of leaveWaiting) {
    const t = leaveType(l.type)?.name ?? "Leave";
    notes.push({ id: `leave:${l.id}:wait`, at: l.createdAt.toISOString(), title: `Leave to approve: ${name.get(l.employeeId) ?? "someone"}`, body: `${t}, ${l.days} day${l.days === 1 ? "" : "s"} from ${l.startDate}`, href: "/leave?tab=approve", tone: "info" });
  }
  for (const l of myLeave) {
    const ok = l.status === "APPROVED";
    notes.push({ id: `leave:${l.id}:${l.status.toLowerCase()}`, at: l.decidedAt!.toISOString(), title: `Leave ${ok ? "approved" : "declined"}: ${leaveType(l.type)?.name ?? "leave"}`, body: `${l.startDate} to ${l.endDate}${l.comment ? ` · ${l.comment}` : ""}`, href: "/leave", tone: ok ? "good" : "bad" });
  }
  for (const t of myWeeks) {
    if (t.status === "APPROVED" && t.approvedAt) notes.push({ id: `ts:${t.id}:approved`, at: t.approvedAt.toISOString(), title: "Timesheet approved", body: `Week of ${t.weekStart}`, href: "/time", tone: "good" });
    if (t.status === "RETURNED") notes.push({ id: `ts:${t.id}:returned:${t.updatedAt.getTime()}`, at: t.updatedAt.toISOString(), title: "Timesheet sent back", body: `Week of ${t.weekStart}${t.comment ? ` · ${t.comment}` : ""}`, href: "/time", tone: "warn" });
    for (const a of t.adjustments) notes.push({ id: `ts:${t.id}:adj:${a.day}:${a.at}`, at: a.at, title: "HR adjusted a day on your timesheet", body: `${a.hours} h · ${a.reason}`, href: "/time", tone: "info" });
  }
  for (const c of flagged) {
    if (!(v.manage || v.attendance) && !myReports.includes(c.constituentId)) continue;
    notes.push({ id: `clock:${c.id}:flag`, at: c.at.toISOString(), title: `Clock-in to check: ${byLogin.get(c.constituentId) ?? "someone"}`, body: c.flags.join(" · "), href: "/attendance?tab=review", tone: "warn" });
  }
  for (const c of myClock) notes.push({ id: `clock:${c.id}:queried`, at: c.review!.at, title: "Question about your clock-in", body: `${c.workDate}: ${c.review!.note}`, href: "/attendance", tone: "warn" });
  notes.push(...(await hiringNotes(v, since)));
  notes.push(...(await payrollNotes(v, since)));
  notes.push(...(await growNotes(v, since)));
  return notes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
}

/** Recruitment, joiners and leavers (release 3). */
async function hiringNotes(v: Viewer, since: Date): Promise<Note[]> {
  const uid = v.constituentId;
  const notes: Note[] = [];
  const pending = <T extends { steps: { name: string; role: string; decidedBy?: string }[] }>(r: T) => {
    const step = r.steps.find((s) => !s.decidedBy);
    return step && v.roles.includes(step.role) && !r.steps.some((s) => s.decidedBy === uid) ? step : null;
  };
  const [reqs, mine, offers, ivs, apps, ons, offs] = await Promise.all([
    v.roles.length ? dbClient.db.select().from(Requisitions).where(and(eq(Requisitions.status, "PENDING"), ne(Requisitions.requestedBy, uid))) : Promise.resolve([]),
    dbClient.db.select().from(Requisitions).where(and(eq(Requisitions.requestedBy, uid), inArray(Requisitions.status, ["APPROVED", "REJECTED"]), gt(Requisitions.createdAt, new Date(since.getTime() - 60 * DAY)))),
    v.roles.length
      ? dbClient.db.select({ offer: Offers, candidate: JobApplications.candidate }).from(Offers).innerJoin(JobApplications, eq(JobApplications.id, Offers.applicationId)).where(and(eq(Offers.status, "PENDING_APPROVAL"), ne(Offers.createdBy, uid)))
      : Promise.resolve([]),
    dbClient.db.select({ iv: Interviews, candidate: JobApplications.candidate }).from(Interviews).innerJoin(JobApplications, eq(JobApplications.id, Interviews.applicationId)).where(and(sql`${Interviews.panel} @> ${JSON.stringify([uid])}::jsonb`, ne(Interviews.status, "CANCELLED"))),
    v.recruit
      ? dbClient.db.select({ jobId: JobApplications.jobId, title: Jobs.title, n: sql<number>`count(*)::int`, last: sql<string>`max(${JobApplications.appliedAt})::text` }).from(JobApplications).innerJoin(Jobs, eq(Jobs.id, JobApplications.jobId)).where(and(eq(JobApplications.stage, "APPLIED"), gt(JobApplications.appliedAt, new Date(Date.now() - 7 * DAY)))).groupBy(JobApplications.jobId, Jobs.title)
      : Promise.resolve([]),
    v.employeeId ? dbClient.db.select({ plan: Onboardings, managerId: Employees.managerId, name: Employees.name }).from(Onboardings).innerJoin(Employees, eq(Employees.id, Onboardings.employeeId)).where(eq(Onboardings.status, "IN_PROGRESS")) : Promise.resolve([]),
    v.employeeId ? dbClient.db.select({ plan: Offboardings, managerId: Employees.managerId, name: Employees.name }).from(Offboardings).innerJoin(Employees, eq(Employees.id, Offboardings.employeeId)).where(eq(Offboardings.status, "IN_PROGRESS")) : Promise.resolve([]),
  ]);
  for (const r of reqs) {
    const step = pending(r);
    if (step) notes.push({ id: `req:${r.id}:${step.role}`, at: r.createdAt.toISOString(), title: `Request to hire waiting for you: ${r.title}`, body: step.name, href: `/recruitment/requisitions/${r.id}`, tone: "info" });
  }
  for (const r of mine) {
    const ok = r.status === "APPROVED";
    const last = [...r.steps].reverse().find((s) => s.decidedBy);
    notes.push({ id: `req:${r.id}:${r.status.toLowerCase()}`, at: last?.at ?? r.createdAt.toISOString(), title: `Request to hire ${ok ? "approved" : "declined"}: ${r.title}`, body: ok ? "HR can now advertise the role." : (last?.comment ?? null), href: `/recruitment/requisitions/${r.id}`, tone: ok ? "good" : "bad" });
  }
  for (const { offer, candidate } of offers) {
    const step = pending(offer);
    if (step) notes.push({ id: `offer:${offer.id}:${step.role}`, at: offer.createdAt.toISOString(), title: `Offer waiting for you: ${candidate.name}`, body: step.name, href: `/recruitment/candidates/${offer.applicationId}`, tone: "info" });
  }
  const ivIds = ivs.map((i) => i.iv.id);
  const done = ivIds.length ? new Set((await dbClient.db.select({ id: Scorecards.interviewId }).from(Scorecards).where(and(eq(Scorecards.interviewer, uid), inArray(Scorecards.interviewId, ivIds)))).map((s) => s.id)) : new Set<string>();
  for (const { iv, candidate } of ivs) {
    if (done.has(iv.id) || iv.at.getTime() < since.getTime()) continue;
    const past = iv.at.getTime() < Date.now();
    notes.push({ id: `iv:${iv.id}:${past ? "score" : "booked"}`, at: past ? iv.at.toISOString() : iv.createdAt.toISOString(), title: past ? `Scorecard due: ${candidate.name}` : `You're on an interview panel: ${candidate.name}`, body: iv.at.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Accra" }), href: `/recruitment/candidates/${iv.applicationId}`, tone: past ? "warn" : "info" });
  }
  for (const a of apps) notes.push({ id: `apps:${a.jobId}:${a.n}`, at: new Date(a.last).toISOString(), title: `${a.n} new application${a.n === 1 ? "" : "s"}: ${a.title}`, body: "Waiting to be read", href: `/recruitment/jobs/${a.jobId}`, tone: "info" });
  const soon = new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);
  for (const [kind, rows] of [["on", ons], ["off", offs]] as const) {
    for (const { plan, managerId, name: who } of rows) {
      for (const t of plan.tasks) {
        const owns = (t.owner === "MANAGER" && managerId === v.employeeId) || (t.owner === "EMPLOYEE" && plan.employeeId === v.employeeId);
        if (!owns || t.done || t.due > soon) continue;
        notes.push({ id: `${kind}:${plan.id}:${t.id}`, at: `${t.due}T06:00:00.000Z`, title: `${kind === "on" ? "Onboarding" : "Exit"} task: ${t.title}`, body: plan.employeeId === v.employeeId ? `Due ${t.due}` : `${who} · due ${t.due}`, href: kind === "on" ? "/onboarding" : "/offboarding", tone: t.due < new Date().toISOString().slice(0, 10) ? "warn" : "info" });
      }
    }
  }
  return notes;
}

/** Payroll, pay items and loans (release 4). */
async function payrollNotes(v: Viewer, since: Date): Promise<Note[]> {
  const uid = v.constituentId;
  const notes: Note[] = [];
  const has = (...r: string[]) => r.some((x) => v.roles.includes(x));
  if (v.pay) {
    for (const r of await dbClient.db.select().from(PayRuns).where(inArray(PayRuns.status, ["CALCULATED", "HR_APPROVED", "APPROVED"]))) {
      const label = monthLabel(r.period);
      if (r.status === "CALCULATED" && has("hr.manager") && r.preparedBy !== uid) notes.push({ id: `run:${r.id}:hr`, at: (r.calculatedAt ?? r.createdAt).toISOString(), title: `Payroll to check: ${label}`, body: `${r.headcount} people`, href: `/payroll/${r.id}`, tone: "info" });
      if (r.status === "HR_APPROVED" && has("hr.payroll_approver") && r.preparedBy !== uid && r.hrApprovedBy !== uid) notes.push({ id: `run:${r.id}:approve`, at: (r.hrApprovedAt ?? r.createdAt).toISOString(), title: `Payroll to approve: ${label}`, body: `${r.headcount} people`, href: `/payroll/${r.id}`, tone: "info" });
      if (r.status === "APPROVED" && has("hr.payroll_officer", "hr.payroll_approver")) notes.push({ id: `run:${r.id}:approved`, at: (r.approvedAt ?? r.createdAt).toISOString(), title: `Payroll approved: ${label}`, body: "Record YPF Finance's payment reference once it has paid.", href: `/payroll/${r.id}`, tone: "good" });
    }
  }
  if (v.employeeId) {
    const mine = await dbClient.db
      .select({ id: Payslips.id, period: Payslips.period, paidAt: PayRuns.paidAt })
      .from(Payslips)
      .innerJoin(PayRuns, eq(PayRuns.id, Payslips.runId))
      .where(and(eq(Payslips.employeeId, v.employeeId), eq(PayRuns.status, "PAID"), gt(PayRuns.paidAt, since)));
    for (const s of mine) notes.push({ id: `slip:${s.id}`, at: s.paidAt!.toISOString(), title: `Your ${monthLabel(s.period)} payslip is ready`, body: null, href: `/me/payslips/${s.id}`, tone: "good" });
  }
  if (has("hr.manager", "hr.payroll_approver")) {
    const waiting = await dbClient.db.select({ id: PayItems.id, at: PayItems.requestedAt }).from(PayItems).where(and(eq(PayItems.status, "PENDING"), ne(PayItems.requestedBy, uid)));
    for (const i of waiting) notes.push({ id: `item:${i.id}:waiting`, at: i.at.toISOString(), title: "Pay item to approve", body: null, href: "/payroll/items", tone: "info" });
  }
  for (const i of await dbClient.db.select().from(PayItems).where(and(eq(PayItems.requestedBy, uid), ne(PayItems.status, "PENDING"), gt(PayItems.decidedAt, since)))) {
    notes.push({ id: `item:${i.id}:${i.status.toLowerCase()}`, at: i.decidedAt!.toISOString(), title: `Pay item ${i.status === "APPROVED" ? "approved" : "declined"}`, body: i.note, href: "/payroll/items", tone: i.status === "APPROVED" ? "good" : "bad" });
  }
  for (const l of await dbClient.db.select().from(StaffLoans).where(eq(StaffLoans.status, "PENDING"))) {
    const step = l.steps.find((x) => !x.decidedBy);
    if (step && v.roles.includes(step.role) && l.employeeId !== v.employeeId && !l.steps.some((x) => x.decidedBy === uid))
      notes.push({ id: `loan:${l.id}:${step.role}`, at: l.requestedAt.toISOString(), title: `${l.type === "SALARY_ADVANCE" ? "Salary advance" : "Staff loan"} waiting for you: ${l.number}`, body: step.name, href: "/loans", tone: "info" });
  }
  if (v.employeeId) {
    for (const l of await dbClient.db.select().from(StaffLoans).where(and(eq(StaffLoans.employeeId, v.employeeId), inArray(StaffLoans.status, ["APPROVED", "REJECTED", "REPAYING"])))) {
      const last = [...l.steps].reverse().find((x) => x.at);
      if (l.status === "REPAYING" && l.paidOutAt && l.paidOutAt > since) notes.push({ id: `loan:${l.id}:paid`, at: l.paidOutAt.toISOString(), title: "Your loan has been paid out", body: `Repayments of GHS ${l.monthly} come off your pay from ${monthLabel(l.schedule[0]?.period ?? "")}.`, href: "/loans", tone: "good" });
      else if (l.status !== "REPAYING" && last?.at && new Date(last.at) > since)
        notes.push({ id: `loan:${l.id}:${l.status.toLowerCase()}`, at: last.at, title: l.status === "APPROVED" ? "Your loan is approved. YPF Finance will pay it out." : "About your loan request", body: last.comment ?? null, href: "/loans", tone: l.status === "APPROVED" ? "good" : "warn" });
    }
  }
  return notes;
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
