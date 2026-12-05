/**
 * Release 5 notifications (worked out when asked, like the rest in
 * notifications.ts): reviews waiting for you, your review ready, kudos for
 * you, an improvement plan about you, training assigned or overdue, training
 * and welfare requests waiting for the HR Manager and decisions on yours,
 * welfare waiting for its payment reference, break-glass case access waiting
 * for your step or granted to you, and surveys you haven't answered.
 *
 * No case details, ratings or amounts beyond your own appear in the text.
 */
import { and, eq, gt, ne, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { Courses, Employees, ErCases, Kudos, Pips, ReviewCycles, Reviews, TrainingRecords, TrainingRequests, WelfareRequests } from "../db/schema";
import { todayIso } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { welfareLabel } from "./benefits";
import type { Viewer } from "./records";
import { surveysToAnswer } from "./surveys";

type Note = { id: string; at: string; title: string; body: string | null; href: string | null; tone: "good" | "warn" | "bad" | "info" };
const DAY = 86_400_000;

export async function growNotes(v: Viewer, since: Date): Promise<Note[]> {
  const uid = v.constituentId;
  const me = v.employeeId;
  const has = (...r: string[]) => r.some((x) => v.roles.includes(x));
  const t = todayIso();
  const notes: Note[] = [];

  const [reviews, kudos, pips, training, trainingReqs, welfare, cases, surveys] = await Promise.all([
    me || has(HrRoles.MANAGER)
      ? dbClient.db
          .select({ r: Reviews, cycle: ReviewCycles.name, selfDue: ReviewCycles.selfDue, managerDue: ReviewCycles.managerDue, name: Employees.name })
          .from(Reviews)
          .innerJoin(ReviewCycles, eq(ReviewCycles.id, Reviews.cycleId))
          .innerJoin(Employees, eq(Employees.id, Reviews.employeeId))
          .where(
            and(
              eq(ReviewCycles.status, "OPEN"),
              or(me ? eq(Reviews.employeeId, me) : sql`false`, me ? eq(Reviews.managerId, me) : sql`false`, has(HrRoles.MANAGER) ? eq(Reviews.status, "CALIBRATION") : sql`false`),
            ),
          )
      : Promise.resolve([]),
    me ? dbClient.db.select({ k: Kudos, from: Constituents.firstName }).from(Kudos).leftJoin(Constituents, eq(Constituents.id, Kudos.fromId)).where(and(eq(Kudos.toId, me), gt(Kudos.at, since))) : Promise.resolve([]),
    me ? dbClient.db.select({ id: Pips.id, employeeId: Pips.employeeId, managerId: Pips.managerId, createdAt: Pips.createdAt, status: Pips.status, end: Pips.end }).from(Pips).where(and(eq(Pips.status, "ACTIVE"), or(eq(Pips.employeeId, me), eq(Pips.managerId, me)))) : Promise.resolve([]),
    me
      ? dbClient.db
          .select({ id: TrainingRecords.id, due: TrainingRecords.due, createdAt: TrainingRecords.createdAt, title: Courses.title })
          .from(TrainingRecords)
          .innerJoin(Courses, eq(Courses.id, TrainingRecords.courseId))
          .where(and(eq(TrainingRecords.employeeId, me), ne(TrainingRecords.status, "COMPLETED")))
      : Promise.resolve([]),
    dbClient.db
      .select({ r: TrainingRequests, name: Employees.name })
      .from(TrainingRequests)
      .innerJoin(Employees, eq(Employees.id, TrainingRequests.employeeId))
      .where(
        or(
          has(HrRoles.MANAGER) ? and(eq(TrainingRequests.status, "PENDING"), me ? ne(TrainingRequests.employeeId, me) : sql`true`) : sql`false`,
          me ? and(eq(TrainingRequests.employeeId, me), ne(TrainingRequests.status, "PENDING"), gt(TrainingRequests.at, new Date(since.getTime() - 30 * DAY))) : sql`false`,
        ),
      ),
    dbClient.db
      .select({ w: WelfareRequests, name: Employees.name })
      .from(WelfareRequests)
      .innerJoin(Employees, eq(Employees.id, WelfareRequests.employeeId))
      .where(
        or(
          has(HrRoles.MANAGER) ? and(eq(WelfareRequests.status, "PENDING"), me ? ne(WelfareRequests.employeeId, me) : sql`true`) : sql`false`,
          has(HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER) ? eq(WelfareRequests.status, "APPROVED") : sql`false`,
          me ? and(eq(WelfareRequests.employeeId, me), ne(WelfareRequests.status, "PENDING"), gt(WelfareRequests.at, new Date(since.getTime() - 30 * DAY))) : sql`false`,
        ),
      ),
    v.cases || v.breakGlass ? dbClient.db.select({ id: ErCases.id, number: ErCases.number, kind: ErCases.kind, access: ErCases.access }).from(ErCases).where(ne(ErCases.status, "CLOSED")) : Promise.resolve([]),
    surveysToAnswer(v),
  ]);

  for (const { r, cycle, selfDue, managerDue, name } of reviews) {
    if (r.employeeId === me && r.status === "SELF") notes.push({ id: `review:${r.id}:self`, at: r.updatedAt.toISOString(), title: `Your self-review is open: ${cycle}`, body: `Due ${selfDue}`, href: "/performance?tab=reviews", tone: selfDue < t ? "warn" : "info" });
    if (r.managerId === me && r.employeeId !== me && r.status === "MANAGER") notes.push({ id: `review:${r.id}:manager`, at: r.updatedAt.toISOString(), title: `Review to write: ${name}`, body: `${cycle}, due ${managerDue}`, href: "/performance?tab=reviews", tone: managerDue < t ? "warn" : "info" });
    if (has(HrRoles.MANAGER) && r.status === "CALIBRATION" && r.employeeId !== me) notes.push({ id: `review:${r.id}:calibrate`, at: r.updatedAt.toISOString(), title: `Review to calibrate: ${name}`, body: cycle, href: "/performance?tab=calibration", tone: "info" });
    if (r.employeeId === me && r.status === "DONE" && !r.acknowledgedAt) notes.push({ id: `review:${r.id}:done`, at: r.updatedAt.toISOString(), title: `Your review is ready: ${cycle}`, body: "Read it and acknowledge it.", href: "/performance?tab=reviews", tone: "good" });
  }
  for (const { k, from } of kudos) notes.push({ id: `kudos:${k.id}`, at: k.at.toISOString(), title: `Kudos${from ? ` from ${from}` : ""}: ${k.value}`, body: k.message, href: "/performance?tab=kudos", tone: "good" });
  for (const p of pips) {
    if (p.employeeId === me) notes.push({ id: `pip:${p.id}:you`, at: p.createdAt.toISOString(), title: "An improvement plan has been agreed with you", body: `Runs to ${p.end}. Your manager and HR will support you.`, href: "/performance?tab=pips", tone: "warn" });
    else if (p.end <= t) notes.push({ id: `pip:${p.id}:end`, at: `${p.end}T00:00:00.000Z`, title: "An improvement plan has reached its end date", body: "Record the outcome.", href: "/performance?tab=pips", tone: "info" });
  }
  for (const x of training) {
    const overdue = !!x.due && x.due < t;
    notes.push({ id: `training:${x.id}:${overdue ? "overdue" : "assigned"}`, at: overdue ? `${x.due}T00:00:00.000Z` : x.createdAt.toISOString(), title: `${overdue ? "Overdue training" : "Training assigned"}: ${x.title}`, body: x.due ? `Due ${x.due}` : null, href: "/learning", tone: overdue ? "warn" : "info" });
  }
  for (const { r, name } of trainingReqs) {
    if (r.status === "PENDING") notes.push({ id: `treq:${r.id}`, at: r.at.toISOString(), title: `Training request: ${name}`, body: r.title, href: "/learning?tab=requests", tone: "info" });
    else notes.push({ id: `treq:${r.id}:${r.status.toLowerCase()}`, at: r.at.toISOString(), title: r.status === "APPROVED" ? `Training approved: ${r.title}` : `About your training request: ${r.title}`, body: r.note, href: "/learning?tab=requests", tone: r.status === "APPROVED" ? "good" : "warn" });
  }
  for (const { w, name } of welfare) {
    const mine = w.employeeId === me;
    if (w.status === "PENDING" && !mine) notes.push({ id: `welfare:${w.id}`, at: w.at.toISOString(), title: `Welfare request: ${name}`, body: welfareLabel(w.kind), href: "/benefits?tab=welfare", tone: "info" });
    else if (w.status === "APPROVED" && !mine) notes.push({ id: `welfare:${w.id}:pay`, at: w.at.toISOString(), title: `Welfare to pay: ${name}`, body: "Record YPF Finance's payment reference once it has paid.", href: "/benefits?tab=welfare", tone: "info" });
    if (mine && w.status !== "PENDING") notes.push({ id: `welfare:${w.id}:${w.status.toLowerCase()}`, at: (w.paidAt ?? w.at).toISOString(), title: w.status === "PAID" ? "Your welfare support has been paid" : w.status === "APPROVED" ? "Your welfare support is approved" : "About your welfare request", body: w.status === "APPROVED" ? "YPF Finance will pay it to your salary account." : null, href: "/benefits?tab=welfare", tone: w.status === "REJECTED" ? "warn" : "good" });
  }
  for (const c of cases) {
    for (const a of c.access) {
      const decided = a.decisions.some((d) => d.by === uid);
      if (a.status === "WAITING_HR" && has(HrRoles.MANAGER) && a.requestedBy !== uid && !decided) notes.push({ id: `access:${a.id}:hr`, at: a.at, title: `Case access to decide: ${c.number}`, body: "Break-glass request", href: "/cases", tone: "warn" });
      if (a.status === "WAITING_ED" && has(HrRoles.EXECUTIVE) && a.requestedBy !== uid && !decided) notes.push({ id: `access:${a.id}:ed`, at: a.decisions[a.decisions.length - 1]?.at ?? a.at, title: `Case access to decide: ${c.number}`, body: "Break-glass request, approved by the HR Manager", href: "/cases", tone: "warn" });
      if (a.requestedBy === uid && (a.status === "APPROVED" || a.status === "DECLINED")) notes.push({ id: `access:${a.id}:${a.status.toLowerCase()}`, at: a.decisions[a.decisions.length - 1]?.at ?? a.at, title: a.status === "APPROVED" ? `Access granted to case ${c.number}` : `Access declined: case ${c.number}`, body: a.status === "APPROVED" && a.expiresAt ? `Ends ${a.expiresAt.slice(0, 16).replace("T", " ")} UTC` : null, href: "/cases", tone: a.status === "APPROVED" ? "good" : "warn" });
    }
  }
  for (const s of surveys) notes.push({ id: `survey:${s.id}`, at: `${s.opens}T00:00:00.000Z`, title: `New survey: ${s.title}`, body: `Anonymous, a few minutes. Closes ${s.closes}.`, href: "/surveys", tone: "info" });
  return notes;
}


/** Inbox tasks from release 5: break-glass case access waiting for your step. */
export async function growTasks(v: Viewer) {
  const out: { id: string; kind: "CASE_ACCESS"; title: string; detail: string; href: string; at: string }[] = [];
  const hr = v.roles.includes(HrRoles.MANAGER);
  const ed = v.roles.includes(HrRoles.EXECUTIVE);
  if (!hr && !ed) return out;
  const rows = await dbClient.db.select({ number: ErCases.number, access: ErCases.access }).from(ErCases).where(ne(ErCases.status, "CLOSED"));
  for (const c of rows)
    for (const a of c.access) {
      if (a.requestedBy === v.constituentId || a.decisions.some((d) => d.by === v.constituentId)) continue;
      if ((a.status === "WAITING_HR" && hr) || (a.status === "WAITING_ED" && ed)) out.push({ id: a.id, kind: "CASE_ACCESS", title: `Case access: ${c.number}`, detail: a.status === "WAITING_HR" ? "Break-glass request, first approval" : "Break-glass request, approved by the HR Manager", href: "/cases", at: a.at });
    }
  return out;
}
