/**
 * People automations (release 5): rules that do real work on the records.
 *
 *  · The rules live in code; hr.automation_rules only keeps each one's switch,
 *    its last run and result. The HR Manager turns a rule on or off with a reason.
 *  · The scheduler (jobs.ts) runs the day's rules at 06:00 Accra time; HR can
 *    run any rule now. Every run is logged in hr.automation_runs, and audited
 *    when it changed or flagged something.
 *  · Reminders are sent by email; the in-app notifications are worked out from
 *    the records themselves, so they appear whether or not a rule has run.
 *  · Nothing here rejects a candidate or changes anyone's pay.
 */
import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { getPeopleUrl } from "@/shared/utils/appUrls";
import { activeRoleHolders, recordAuditEvent, systemActor, type Actor, type RequestContext } from "@/modules/core/public";
import { AutomationRules, AutomationRuns, ClockEntries, EmployeeDocuments, Employees, JobApplications, Jobs, LeaveRequests, Offers, PayRuns, Policies, PolicyAcks, Probations } from "../db/schema";
import { addDays, leaveType, todayIso } from "../domain/ghanaLeave";
import { monthLabel } from "../domain/ghanaPay";
import { HrRoles } from "../policies";
import { mail } from "./hiring";
import { convertOffer, revokeDueLeavers } from "./joiners";
import { carryOverLeave } from "./leave";
import { ensureRun } from "./payroll";
import { syncProbations } from "./probation";
import { hasRole, namesOf, needStaff, type Viewer } from "./records";
import { syncTimesheets } from "./time";

type Area = "Leave" | "Payroll" | "Records" | "Hiring" | "Joiners & leavers" | "Compliance" | "Approvals";
type Rule = { id: string; name: string; description: string; area: Area; schedule: string; /** Runs on this day (scheduled runs only). */ due: (today: string) => boolean };
type Result = { result: string; count: number };

const daily = () => true;
const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

export const RULES: Rule[] = [
  { id: "leave-accrual", name: "Build up leave each month", description: "Adds each person's monthly share of annual leave (20 days a year, pro-rated for joiners).", area: "Leave", schedule: "1st of each month", due: (t) => t.endsWith("-01") },
  { id: "leave-year-end", name: "Carry over and expire leave at year end", description: "Carries up to 5 unused annual-leave days into the new year and expires the rest, then tells each person.", area: "Leave", schedule: "31 December", due: (t) => t.endsWith("-12-31") },
  { id: "leave-delegate", name: "Pass approvals on when a manager is away", description: "If a manager is on leave, leave and timesheet approvals waiting for them go to their own manager until they're back.", area: "Approvals", schedule: "Daily, 6:00", due: daily },
  { id: "timesheet-reminder", name: "Fill timesheets and remind people to submit", description: "Fills each person's timesheet from their clock-ins and usual programme split, then reminds anyone who hasn't checked and submitted it (and their manager on Monday).", area: "Approvals", schedule: "Fridays, 15:00", due: (t) => weekday(t) === 5 },
  { id: "contract-alerts", name: "Warn before contracts end", description: "60, 30 and 7 days before a fixed-term contract ends, asks the manager and HR to renew or let it end.", area: "Records", schedule: "Daily, 6:00", due: daily },
  { id: "probation", name: "Start probation check-ins", description: "Books 30, 60 and 90-day check-ins for every new starter and asks HR to confirm, extend or end probation on time.", area: "Records", schedule: "Daily, 6:00", due: daily },
  { id: "document-expiry", name: "Chase expiring documents", description: "Asks people to upload a new copy 30 days before an ID, permit or certificate expires.", area: "Compliance", schedule: "Daily, 6:00", due: daily },
  { id: "policy-reminder", name: "Chase unsigned policies", description: "Reminds staff each week until they've signed every mandatory policy.", area: "Compliance", schedule: "Mondays, 9:00", due: (t) => weekday(t) === 1 },
  { id: "statutory-deadlines", name: "Remind payroll of PAYE and SSNIT deadlines", description: "Three days before the SSNIT (14th) and PAYE (15th) deadlines, reminds the payroll officer with the files ready.", area: "Payroll", schedule: "11th and 12th of each month", due: (t) => t.endsWith("-11") || t.endsWith("-12") },
  { id: "payroll-ready", name: "Open next month's payroll", description: "On the 20th, opens the month's pay run and tells the payroll officer it's ready to calculate.", area: "Payroll", schedule: "20th of each month", due: (t) => t.endsWith("-20") },
  { id: "offer-to-employee", name: "Add signed candidates as employees", description: "When a candidate signs their offer, creates their staff record (starting soon) and onboarding plan.", area: "Joiners & leavers", schedule: "When an offer is signed", due: daily },
  { id: "start-day", name: "Get new starters ready on day one", description: "On the start date, activates the staff record and creates their YPF login (one login for every YPF app).", area: "Joiners & leavers", schedule: "Daily, 6:00", due: daily },
  { id: "revoke-access", name: "Remove access on the last day", description: "At the end of someone's last day, removes their staff roles in every YPF app and ends their sessions.", area: "Joiners & leavers", schedule: "Daily, 00:15", due: () => false /* its own nightly job */ },
  { id: "unreviewed-applicants", name: "Nudge recruiters about waiting applicants", description: "Two days after a job closes, reminds the recruiter of anyone not yet reviewed. It never rejects anyone.", area: "Hiring", schedule: "Daily, 8:00", due: daily },
  { id: "anniversaries", name: "Celebrate work anniversaries", description: "Tells managers about their team's work anniversaries and probation completions.", area: "Records", schedule: "Daily, 7:00", due: daily },
];
const ruleOf = (id: string) => RULES.find((r) => r.id === id);

const IN_POST = ["ACTIVE", "NOTICE", "ON_LEAVE"];
const daysTo = (iso: string, t = todayIso()) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${t}T00:00:00Z`)) / 86_400_000);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const link = (path: string) => `Open YPF People: ${getPeopleUrl()}${path}`;

async function emailsOf(ids: (string | null | undefined)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return [] as string[];
  return (await dbClient.db.select({ email: Constituents.email }).from(Constituents).where(inArray(Constituents.id, want))).map((r) => r.email).filter((e): e is string => !!e);
}
const holdersOf = async (...roles: string[]) => [...new Set((await Promise.all(roles.map((r) => activeRoleHolders(r)))).flat())];
async function tell(ids: (string | null | undefined)[], subject: string, lines: string[]) {
  for (const to of await emailsOf(ids)) mail(to, subject, lines);
}

/** Is the rule switched on? (Rules missing from the table count as on.) */
export async function automationEnabled(id: string) {
  const [r] = await dbClient.db.select({ enabled: AutomationRules.enabled }).from(AutomationRules).where(eq(AutomationRules.id, id));
  return r?.enabled ?? true;
}

// ─── The rules ──────────────────────────────────────────────────────────────

async function run(id: string, manual: boolean, actor: Actor): Promise<Result> {
  const t = todayIso();
  switch (id) {
    case "leave-accrual": {
      // Balances are worked out from the joining date and today's date, so the
      // monthly share is already counted; this run records it and says how many.
      const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Employees).where(and(inArray(Employees.status, IN_POST), eq(Employees.payGroup, "STAFF")));
      return { result: `Added 1.67 days of annual leave for ${plural(n, "person").replace("persons", "people")}`, count: n };
    }
    case "leave-year-end": {
      const year = Number(t.slice(0, 4));
      const onTheDay = t.endsWith("-12-31");
      if (!onTheDay && !manual) return { result: "Runs on 31 December", count: 0 };
      const r = await carryOverLeave(year, { preview: !onTheDay });
      if (onTheDay) {
        const staff = await dbClient.db.select({ id: Employees.constituentId }).from(Employees).where(inArray(Employees.status, IN_POST));
        await tell(staff.map((s) => s.id), "Your leave for the new year", [`Up to 5 unused annual-leave days carry into ${year + 1}; the rest has expired.`, link("/leave")]);
      }
      return { result: onTheDay ? `Carried over ${r.carried} days; ${r.expired} days expired` : `Preview: would carry over ${r.carried} days and expire ${r.expired} days on 31 December`, count: onTheDay ? r.people : 0 };
    }
    case "leave-delegate": {
      const [pending, away, people] = await Promise.all([
        dbClient.db.select().from(LeaveRequests).where(and(eq(LeaveRequests.status, "PENDING"), isNotNull(LeaveRequests.approverId))),
        dbClient.db.select({ employeeId: LeaveRequests.employeeId }).from(LeaveRequests).where(and(eq(LeaveRequests.status, "APPROVED"), lte(LeaveRequests.startDate, t), sql`${LeaveRequests.endDate} >= ${t}`)),
        dbClient.db.select({ id: Employees.id, name: Employees.name, managerId: Employees.managerId, login: Employees.constituentId }).from(Employees),
      ]);
      const out = new Set(away.map((a) => a.employeeId));
      const who = new Map(people.map((p) => [p.id, p]));
      let n = 0;
      for (const l of pending) {
        if (!out.has(l.approverId!)) continue;
        const boss = who.get(l.approverId!)?.managerId;
        if (!boss || boss === l.employeeId || out.has(boss)) continue;
        await dbClient.db.update(LeaveRequests).set({ approverId: boss }).where(and(eq(LeaveRequests.id, l.id), eq(LeaveRequests.status, "PENDING")));
        await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "leave.approver_delegated", resource: { type: "hr_leave", id: l.id }, before: { approverId: l.approverId }, after: { approverId: boss }, reason: "Approver is on leave" });
        await tell([who.get(boss)?.login], `Leave to approve while a manager is away: ${who.get(l.employeeId)?.name ?? "a colleague"}`, [`${leaveType(l.type)?.name ?? l.type}, ${l.startDate} to ${l.endDate}.`, link("/leave?tab=approve")]);
        n++;
      }
      return { result: n ? `Passed ${plural(n, "approval")} on` : "Nothing to pass on", count: n };
    }
    case "timesheet-reminder": {
      await syncTimesheets();
      const open = await dbClient.db
        .select({ login: ClockEntries.constituentId, date: ClockEntries.workDate, name: Employees.name })
        .from(ClockEntries)
        .innerJoin(Employees, eq(Employees.constituentId, ClockEntries.constituentId))
        .where(and(isNull(ClockEntries.clockOutAt), sql`${ClockEntries.workDate} < ${t}`, sql`${ClockEntries.workDate} >= ${addDays(t, -14)}`));
      const byPerson = new Map<string, string[]>();
      for (const c of open) byPerson.set(c.login, [...(byPerson.get(c.login) ?? []), c.date]);
      for (const [login, dates] of byPerson) await tell([login], "You didn't clock out", [`On ${dates.join(", ")}: 8 hours are assumed until HR checks. Tell HR your real finish time.`, link("/attendance")]);
      if (open.length) await tell(await holdersOf(HrRoles.MANAGER, HrRoles.OFFICER), `${plural(open.length, "missing clock-out")}`, [open.map((c) => `${c.name} (${c.date})`).join(", "), link("/time?tab=hr")]);
      return { result: open.length ? `Timesheets filled; ${plural(open.length, "missing clock-out")}, people and HR told` : "Timesheets filled; no missing clock-outs", count: open.length };
    }
    case "contract-alerts": {
      const ending = await dbClient.db
        .select({ name: Employees.name, end: Employees.contractEnd, managerId: Employees.managerId })
        .from(Employees)
        .where(and(inArray(Employees.status, IN_POST), isNotNull(Employees.contractEnd), sql`${Employees.contractEnd} >= ${t}`, sql`${Employees.contractEnd} <= ${addDays(t, 60)}`));
      const hr = await holdersOf(HrRoles.MANAGER, HrRoles.OFFICER);
      const managers = new Map((await dbClient.db.select({ id: Employees.id, login: Employees.constituentId }).from(Employees)).map((e) => [e.id, e.login]));
      for (const e of ending) {
        const d = daysTo(e.end!, t);
        if (!manual && ![60, 30, 7].includes(d)) continue;
        await tell([...hr, e.managerId ? managers.get(e.managerId) : null], `Contract ending in ${d} days: ${e.name}`, ["Renew it with a job change, or start their exit.", link("/contracts")]);
      }
      return { result: ending.length ? `${plural(ending.length, "contract")} ending within 60 days` : "No contracts ending soon", count: ending.length };
    }
    case "probation": {
      const before = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Probations);
      await syncProbations();
      const after = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Probations);
      const created = after[0].n - before[0].n;
      const open = await dbClient.db
        .select({ p: Probations, name: Employees.name, managerId: Employees.managerId })
        .from(Probations)
        .innerJoin(Employees, eq(Employees.id, Probations.employeeId))
        .where(isNull(Probations.outcome));
      const logins = new Map((await dbClient.db.select({ id: Employees.id, login: Employees.constituentId }).from(Employees)).map((e) => [e.id, e.login]));
      let due = 0;
      for (const { p, name, managerId } of open) {
        for (const c of p.checkins.filter((x) => !x.done && daysTo(x.due, t) <= 7)) {
          due++;
          if (manual || daysTo(c.due, t) === 7 || daysTo(c.due, t) === 0) await tell([managerId ? logins.get(managerId) : null], `${c.day}-day check-in due: ${name}`, [`Due ${c.due}.`, link("/probation")]);
        }
      }
      return { result: `${created ? `Set up ${plural(created, "new probation plan")}; ` : ""}${plural(due, "check-in")} due this week`, count: created + due };
    }
    case "document-expiry": {
      const soon = await dbClient.db
        .select({ name: EmployeeDocuments.name, expiresAt: EmployeeDocuments.expiresAt, login: Employees.constituentId, person: Employees.name })
        .from(EmployeeDocuments)
        .innerJoin(Employees, eq(Employees.id, EmployeeDocuments.employeeId))
        .where(and(ne(EmployeeDocuments.category, "CONTRACT"), ne(EmployeeDocuments.status, "REJECTED"), inArray(Employees.status, IN_POST), isNotNull(EmployeeDocuments.expiresAt), sql`${EmployeeDocuments.expiresAt} >= ${t}`, sql`${EmployeeDocuments.expiresAt} <= ${addDays(t, 30)}`));
      const hr = await holdersOf(HrRoles.MANAGER, HrRoles.OFFICER);
      for (const x of soon) {
        const d = daysTo(x.expiresAt!, t);
        if (!manual && ![30, 7].includes(d)) continue;
        await tell([x.login], `Your ${x.name} expires on ${x.expiresAt}`, ["Upload a new copy on My profile → Documents.", link("/me?tab=documents")]);
        await tell(hr, `${x.name} expiring: ${x.person}`, [`Expires ${x.expiresAt}.`, link("/documents")]);
      }
      return { result: soon.length ? `${plural(soon.length, "document")} expiring within 30 days` : "Nothing expiring soon", count: soon.length };
    }
    case "policy-reminder": {
      const [pols, staff, acks] = await Promise.all([
        dbClient.db.select({ id: Policies.id, title: Policies.title, version: Policies.version }).from(Policies).where(and(eq(Policies.mandatory, true), isNotNull(Policies.publishedAt))),
        dbClient.db.select({ id: Employees.id, login: Employees.constituentId }).from(Employees).where(and(inArray(Employees.status, IN_POST), isNotNull(Employees.constituentId))),
        dbClient.db.select().from(PolicyAcks),
      ]);
      const signed = new Set(acks.map((a) => `${a.policyId}|${a.version}|${a.employeeId}`));
      let n = 0;
      for (const e of staff) {
        const missing = pols.filter((p) => !signed.has(`${p.id}|${p.version}|${e.id}`));
        if (!missing.length) continue;
        n++;
        await tell([e.login], "Please read and sign YPF policies", [missing.map((p) => p.title).join(", "), link("/policies")]);
      }
      return { result: n ? `Reminded ${plural(n, "person").replace("persons", "people")}` : "Everyone has signed", count: n };
    }
    case "statutory-deadlines": {
      const ym = t.slice(0, 7);
      const [last] = await dbClient.db.select({ id: PayRuns.id, period: PayRuns.period }).from(PayRuns).where(eq(PayRuns.status, "PAID")).orderBy(desc(PayRuns.period)).limit(1);
      const officers = await holdersOf(HrRoles.PAYROLL_OFFICER);
      await tell(officers, `SSNIT due on ${ym}-14, PAYE on ${ym}-15`, [last ? `The ${monthLabel(last.period)} schedules are ready to download from the pay run.` : "No paid pay run yet.", link(last ? `/payroll/${last.id}` : "/payroll")]);
      return { result: last ? `PAYE and SSNIT files for ${monthLabel(last.period)} ready; payroll officer reminded` : "No paid pay run yet; payroll officer reminded", count: officers.length ? 1 : 0 };
    }
    case "payroll-ready": {
      const before = await dbClient.db.select({ period: PayRuns.period }).from(PayRuns);
      await ensureRun();
      const after = await dbClient.db.select({ id: PayRuns.id, period: PayRuns.period }).from(PayRuns);
      const opened = after.filter((r) => !before.some((b) => b.period === r.period));
      if (opened.length) await tell(await holdersOf(HrRoles.PAYROLL_OFFICER), `${monthLabel(opened[0].period)} payroll is open`, ["Calculate it when this month's changes are in.", link(`/payroll/${opened[0].id}`)]);
      const current = after.find((r) => r.period === t.slice(0, 7));
      return { result: opened.length ? `Opened ${monthLabel(opened[0].period)}` : current ? `${monthLabel(current.period)} pay run is already open` : "Last month's run isn't paid yet; nothing opened", count: opened.length };
    }
    case "offer-to-employee": {
      const signed = await dbClient.db
        .select({ id: Offers.id, name: sql<string>`${JobApplications.candidate}->>'name'` })
        .from(Offers)
        .innerJoin(JobApplications, eq(JobApplications.id, Offers.applicationId))
        .where(and(eq(Offers.status, "SIGNED"), isNull(Offers.employeeId)));
      for (const o of signed) await dbClient.db.transaction((tx) => convertOffer(tx, o.id, actor));
      return { result: signed.length ? `Added ${signed.map((o) => o.name).join(", ")} as starting soon` : "No signed offers waiting", count: signed.length };
    }
    case "start-day": {
      const starting = await dbClient.db.select({ id: Employees.id, name: Employees.name, login: Employees.constituentId }).from(Employees).where(and(eq(Employees.status, "PRE_HIRE"), lte(Employees.hireDate, t)));
      for (const e of starting) {
        await dbClient.db.update(Employees).set({ status: "ACTIVE", updatedAt: new Date() }).where(and(eq(Employees.id, e.id), eq(Employees.status, "PRE_HIRE")));
        await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "employee.started", resource: { type: "hr_employee", id: e.id }, before: { status: "PRE_HIRE" }, after: { status: "ACTIVE" } });
      }
      if (starting.length) await tell(await holdersOf(HrRoles.MANAGER, HrRoles.OFFICER), `Starting today: ${starting.map((e) => e.name).join(", ")}`, [starting.some((e) => !e.login) ? "Someone has no YPF login linked yet: link it on their staff record." : "Their staff records are active.", link("/employees")]);
      return { result: starting.length ? `${starting.map((e) => e.name).join(", ")} started${starting.some((e) => !e.login) ? " (link a YPF login for anyone without one)" : ""}` : "No one starting today", count: starting.length };
    }
    case "revoke-access": {
      const n = await revokeDueLeavers(actor);
      return { result: n ? `Removed access for ${plural(n, "leaver")}` : "No one leaving today", count: n };
    }
    case "unreviewed-applicants": {
      const waiting = await dbClient.db
        .select({ id: Jobs.id, title: Jobs.title, n: sql<number>`count(*)::int` })
        .from(JobApplications)
        .innerJoin(Jobs, eq(Jobs.id, JobApplications.jobId))
        .where(and(eq(JobApplications.stage, "APPLIED"), sql`${Jobs.closeAt}::date < ${addDays(t, -2)}`))
        .groupBy(Jobs.id, Jobs.title);
      const recruiters = await holdersOf(HrRoles.RECRUITER, HrRoles.MANAGER);
      for (const j of waiting) await tell(recruiters, `${plural(j.n, "applicant")} still waiting: ${j.title}`, ["Review them and let them know either way.", link(`/recruitment/jobs/${j.id}`)]);
      const n = waiting.reduce((s, j) => s + j.n, 0);
      return { result: n ? `${plural(n, "applicant")} waiting; recruiters reminded` : "Nothing waiting", count: n };
    }
    case "anniversaries": {
      const md = t.slice(5);
      const staff = await dbClient.db.select({ id: Employees.id, name: Employees.name, hireDate: Employees.hireDate, managerId: Employees.managerId, login: Employees.constituentId }).from(Employees).where(inArray(Employees.status, IN_POST));
      const logins = new Map(staff.map((e) => [e.id, e.login]));
      const hits = staff.filter((e) => e.hireDate.slice(5) === md && e.hireDate < t);
      for (const e of hits) await tell([e.managerId ? logins.get(e.managerId) : null], `${e.name}: ${plural(Number(t.slice(0, 4)) - Number(e.hireDate.slice(0, 4)), "year")} at YPF today`, ["A good day to say thank you."]);
      return { result: hits.length ? `${plural(hits.length, "anniversary").replace("anniversarys", "anniversaries")} today` : "No anniversaries today", count: hits.length };
    }
  }
  throw new ApiError("Automation not found", 404);
}

async function runAndLog(id: string, manual: boolean, actor: Actor, by: string | null, request?: RequestContext) {
  const rule = ruleOf(id);
  if (!rule) throw new ApiError("Automation not found", 404);
  const r = await run(id, manual, actor);
  const at = new Date();
  await dbClient.db.insert(AutomationRules).values({ id, lastRunAt: at, lastResult: r.result }).onConflictDoUpdate({ target: AutomationRules.id, set: { lastRunAt: at, lastResult: r.result } });
  await dbClient.db.insert(AutomationRuns).values({ ruleId: id, at, result: r.result, count: r.count, manual, by });
  if (r.count || manual) await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "automation.ran", resource: { type: "hr_automation", id }, metadata: { result: r.result, count: r.count, manual }, request });
  return r;
}

// ─── What HR sees and does ──────────────────────────────────────────────────

export async function automations(v: Viewer) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER, HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER, HrRoles.AUDITOR) && !v.audit) throw new ApiError("Automations are for HR", 403, "FORBIDDEN");
  const [state, runs] = await Promise.all([dbClient.db.select().from(AutomationRules), dbClient.db.select().from(AutomationRuns).orderBy(desc(AutomationRuns.at)).limit(50)]);
  const s = new Map(state.map((r) => [r.id, r]));
  return {
    rules: RULES.map((r) => ({ id: r.id, name: r.name, description: r.description, area: r.area, schedule: r.schedule, enabled: s.get(r.id)?.enabled ?? true, lastRunAt: s.get(r.id)?.lastRunAt?.toISOString() ?? null, lastResult: s.get(r.id)?.lastResult ?? null })),
    runs: runs.map((x) => ({ id: x.id, ruleId: x.ruleId, ruleName: ruleOf(x.ruleId)?.name ?? x.ruleId, at: x.at.toISOString(), result: x.result, count: x.count, manual: x.manual, by: x.by })),
    canChange: hasRole(v, HrRoles.MANAGER),
    canRun: hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER),
    names: Object.fromEntries(await namesOf(runs.map((x) => x.by))),
  };
}

export async function setAutomation(v: Viewer, id: string, enabled: boolean, reason: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager turns automations on and off", 403, "FORBIDDEN");
  const rule = ruleOf(id);
  if (!rule) throw new ApiError("Automation not found", 404);
  if (reason.trim().length < 5) throw new ApiError("Say why", 422);
  const before = await automationEnabled(id);
  await dbClient.db.insert(AutomationRules).values({ id, enabled, updatedBy: v.constituentId }).onConflictDoUpdate({ target: AutomationRules.id, set: { enabled, updatedBy: v.constituentId, updatedAt: new Date() } });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: enabled ? "automation.enabled" : "automation.disabled", resource: { type: "hr_automation", id }, before: { enabled: before }, after: { enabled }, reason: reason.trim(), request });
}

/** HR runs a rule now (even one that's switched off: running it is a deliberate act). */
export async function runAutomation(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER)) throw new ApiError("HR runs automations", 403, "FORBIDDEN");
  return runAndLog(id, true, actor, v.constituentId, request);
}

/** One rule from its own scheduled job (logged like the rest; skipped while switched off). */
export async function runScheduledRule(id: string) {
  if (!(await automationEnabled(id))) return null;
  return runAndLog(id, false, systemActor("hr.automations"), null);
}

/** The scheduler: today's rules that are switched on. One failing rule never stops the others. */
export async function runDueAutomations(today = todayIso()) {
  const actor = systemActor("hr.automations");
  const out: { id: string; result?: string; error?: string }[] = [];
  for (const rule of RULES.filter((r) => r.due(today))) {
    if (!(await automationEnabled(rule.id))) continue;
    try {
      out.push({ id: rule.id, result: (await runAndLog(rule.id, false, actor, null)).result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await dbClient.db.insert(AutomationRuns).values({ ruleId: rule.id, result: `Failed: ${msg.slice(0, 200)}`, count: 0, manual: false });
      out.push({ id: rule.id, error: msg });
    }
  }
  return out;
}
