/**
 * GTAI, the YPF People assistant (release 5), and the integrations list.
 *
 *  · It answers from records the person may already see, never more: their own
 *    pay and leave; probations for their team (all of them for HR); contracts,
 *    headcount detail and payroll cost only for the roles that may see them.
 *  · It explains, finds and points. It never approves, changes pay or decides
 *    about people, and it never sends anything to an outside AI service: the
 *    answers are worked out here from the records.
 *  · The HR Manager switches it, payslip questions and HR insights on or off in
 *    Settings → GTAI. Questions are not stored.
 */
import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Departments, Employees, JobApplications, Jobs, PayRuns, Policies, PolicyAcks, Probations } from "../db/schema";
import { addDays, todayIso } from "../domain/ghanaLeave";
import { monthLabel } from "../domain/ghanaPay";
import { HrRoles } from "../policies";
import { approvedLeaveBetween, balancesFor } from "./leave";
import { myPayslips } from "./payroll";
import { getSettings, hasRole, needStaff, type Viewer } from "./records";

type Answer = { text: string; rows?: [string, string][]; links?: { label: string; href: string }[]; followUps?: string[] };

const IN_POST = ["ACTIVE", "NOTICE", "ON_LEAVE"];
const ghs = (m: string | number) => `GHS ${Number(m).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const daysTo = (iso: string) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${todayIso()}T00:00:00Z`)) / 86_400_000);

const HOW: [RegExp, string, string, string][] = [
  [/letter|confirm.*employ|visa|embassy/, "Ask for a letter from **My profile → Letters**. Choose the kind (employment, salary, introduction), who it's for and why. HR issues it, usually within two working days, with a QR code anyone can scan to check it.", "Ask for a letter", "/me?tab=letters"],
  [/loan|advance|borrow/, "You can ask for a **salary advance** (repaid from next month's pay) or a **staff loan** (interest-free, over up to 12 months) once you're confirmed after probation. HR and the payroll approver decide; repayments come off your pay automatically.", "Loans & advances", "/loans"],
  [/bank|momo|salary account/, "Change your salary account on **My profile → Salary account → Change**, confirmed with your approval PIN. HR checks it with you, then it waits 48 hours before payroll uses it. That stops payroll fraud.", "My profile", "/me"],
  [/timesheet|hours/, "Check **Timesheets** each week: it's filled from your clock-ins and usual programme split. Adjust if needed, then submit. Approved hours tell Finance which donor grant pays for your time.", "Timesheets", "/time"],
  [/grievance|complain|concern|harass|safeguard|speak up/, "You can raise it in confidence on **Speak up**, anonymously if you want. Safeguarding concerns get a response within 24 hours. If a child is in danger now, call 191 first.", "Speak up", "/speak-up"],
  [/training|course|learn/, "See your mandatory training and the course catalogue in **Learning**, or ask for funded training; the HR Manager decides and YPF Finance pays the provider.", "Learning", "/learning"],
  [/welfare|bereave|wedding|baby|hospital|benefit|health|insurance|provident/, "Benefits & welfare shows your health cover and provident fund. The staff welfare fund pays fixed amounts at life's big moments: bereavement GHS 1,000, wedding GHS 500, new baby GHS 500, hospital stay GHS 300.", "Benefits & welfare", "/benefits"],
  [/goal|review|appraisal|feedback|kudos/, "Your goals, reviews and kudos are in **Performance**. Write your self-review when a cycle opens; your manager adds theirs and HR calibrates.", "Performance", "/performance"],
];

export async function askGtai(v: Viewer, question: string): Promise<Answer> {
  needStaff(v);
  const g = (await getSettings()).gtai as { enabled: boolean; staffPayslipQA: boolean; hrInsights: boolean };
  if (!g.enabled) return { text: "GTAI is switched off for YPF People. The HR Manager can turn it on in Settings → GTAI." };
  const q = question.toLowerCase().trim().slice(0, 500);
  const hr = hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER);
  const exec = hasRole(v, HrRoles.EXECUTIVE);
  const recruiter = hr || hasRole(v, HrRoles.RECRUITER);
  const insights = g.hrInsights && (hr || exec);
  const [me] = v.employeeId ? await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(eq(Employees.id, v.employeeId)) : [];
  const first = me?.name.split(" ")[0] ?? "";

  if (/(pay|salary|net).*(lower|less|different|change|drop|higher|more|why)|why.*(pay|net)/.test(q)) {
    if (!g.staffPayslipQA) return { text: "Payslip questions are switched off. Ask the payroll team." };
    const slips = await myPayslips(v);
    if (slips.length < 2) return { text: "I need two paid payslips to compare. You'll see your first comparison after your second payday." };
    const [a, b] = slips;
    const diff = Number(a.net) - Number(b.net);
    const rows: [string, string][] = [];
    for (const l of [...a.lines, ...b.lines.filter((x) => !a.lines.some((y) => y.code === x.code))]) {
      if (l.kind === "EMPLOYER") continue;
      const now = Number(a.lines.find((x) => x.code === l.code)?.amount ?? 0);
      const then = Number(b.lines.find((x) => x.code === l.code)?.amount ?? 0);
      if (Math.abs(now - then) >= 0.01) rows.push([`${l.name} (${l.kind === "DEDUCTION" ? "deduction" : "earning"})`, `${then.toFixed(2)} → ${now.toFixed(2)}`]);
    }
    return {
      text: Math.abs(diff) < 0.01 ? `Your net pay for ${a.periodLabel} was the same as ${b.periodLabel}: **${ghs(a.net)}**.` : `Your net pay for **${a.periodLabel}** was **${ghs(a.net)}**, ${diff < 0 ? "down" : "up"} **${ghs(Math.abs(diff))}** on ${b.periodLabel}. Here's what changed:`,
      rows: rows.length ? rows : undefined,
      links: [{ label: `${a.periodLabel} payslip`, href: `/me/payslips/${a.id}` }],
      followUps: ["How much leave do I have?", "How is PAYE worked out?"],
    };
  }

  if (/paye|tax|ssnit/.test(q) && /how|work|calculat|what/.test(q)) {
    return {
      text: "**SSNIT** is 5.5% of your basic salary (YPF adds 13% on top, which isn't taken from your pay).\n**PAYE** is income tax on your *chargeable* pay: basic plus taxable allowances, minus your SSNIT. It's charged in bands: the first GHS 490 a month is tax-free, then 5%, 10%, 17.5%, 25%, 30% and 35% on the higher slices.\nInterns and national service people aren't on SSNIT.",
      links: [{ label: "Pay rules", href: "/settings?tab=pay" }, { label: "My payslips", href: "/me/payslips" }],
    };
  }

  if (/leave|holiday|days off|time off/.test(q) && !/who/.test(q)) {
    if (!me) return { text: "You don't have an employee record, so there's no leave balance to show." };
    const b = (await balancesFor(me.id)).filter((x) => x.entitled > 0);
    return { text: `${first}, here's what you have left this year (working days):`, rows: b.map((x) => [x.name, `${x.left} of ${x.entitled}${x.booked ? ` (${x.booked} booked)` : ""}`]), links: [{ label: "Request leave", href: "/leave?new=1" }], followUps: ["Who's away this week?"] };
  }

  if (/who.*(away|off|leave|out)|away (today|this week)/.test(q)) {
    const t = todayIso();
    const away = await approvedLeaveBetween(t, addDays(t, 7));
    const names = new Map((await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees)).map((e) => [e.id, e.name]));
    return {
      text: away.length ? `${away.length} ${away.length === 1 ? "person is" : "people are"} away in the next 7 days (reasons stay private):` : "No one has approved leave in the next 7 days.",
      rows: away.map((l) => [names.get(l.employeeId) ?? "Colleague", l.startDate === l.endDate ? l.startDate : `${l.startDate} to ${l.endDate}`]),
      links: [{ label: "Leave calendar", href: "/leave?tab=calendar" }],
    };
  }

  if (/probation/.test(q)) {
    if (!hr && !me) return { text: "No probations to look at for you." };
    if (hr && !g.hrInsights) return { text: "HR insights are switched off in Settings → GTAI.", links: [{ label: "Probation", href: "/probation" }] };
    const list = await dbClient.db
      .select({ name: Employees.name, end: Probations.endDate, checkins: Probations.checkins })
      .from(Probations)
      .innerJoin(Employees, eq(Employees.id, Probations.employeeId))
      .where(and(isNull(Probations.outcome), hr ? undefined : eq(Employees.managerId, me!.id)))
      .orderBy(Probations.endDate);
    if (!list.length) return { text: "No probations to look at for you." };
    return { text: "Probations coming up:", rows: list.map((p) => [p.name, `ends ${p.end} · ${p.checkins.filter((c) => c.done).length}/3 check-ins`]), links: [{ label: "Probation", href: "/probation" }] };
  }

  if (/contract/.test(q) && /(end|expir|renew)/.test(q)) {
    if (!insights) return { text: "Contract dates are for HR. Ask HR about your own contract, or see it on My profile.", links: [{ label: "My profile", href: "/me" }] };
    const list = await dbClient.db
      .select({ name: Employees.name, end: Employees.contractEnd })
      .from(Employees)
      .where(and(ne(Employees.status, "TERMINATED"), isNotNull(Employees.contractEnd), lte(Employees.contractEnd, addDays(todayIso(), 120))))
      .orderBy(Employees.contractEnd);
    return { text: list.length ? `${list.length} contract${list.length === 1 ? " ends" : "s end"} in the next 4 months:` : "No contracts end in the next 4 months.", rows: list.map((e) => [e.name, `${e.end} (${daysTo(e.end!)} days)`]), links: [{ label: "Contracts", href: "/contracts" }] };
  }

  if (/(payroll|staff|salary) cost|cost.*(programme|grant|payroll)|how much.*payroll/.test(q)) {
    if (!v.pay || !g.hrInsights) return { text: "Payroll figures are for the payroll team, HR Manager and approvers. I can only show what you're allowed to see." };
    const [run] = await dbClient.db.select().from(PayRuns).where(eq(PayRuns.status, "PAID")).orderBy(desc(PayRuns.period)).limit(1);
    if (!run) return { text: "No payroll has been paid yet." };
    return {
      text: `**${monthLabel(run.period)}** payroll: ${run.headcount} people.`,
      rows: [["Gross pay", ghs(run.gross)], ["Net pay", ghs(run.net)], ["PAYE", ghs(run.paye)], ["SSNIT (employee + employer)", ghs(Number(run.ssnitEmployee) + Number(run.ssnitEmployer))], ["Cost to YPF", ghs(run.employerCost)]],
      links: [{ label: "Open the pay run", href: `/payroll/${run.id}` }],
    };
  }

  if (/headcount|how many (staff|people|employees)/.test(q)) {
    const rows = await dbClient.db
      .select({ name: Departments.name, n: sql<number>`count(${Employees.id})::int` })
      .from(Departments)
      .leftJoin(Employees, and(eq(Employees.departmentId, Departments.id), inArray(Employees.status, IN_POST)))
      .groupBy(Departments.name)
      .orderBy(Departments.name);
    const total = rows.reduce((s, r) => s + r.n, 0);
    return { text: `YPF has **${total}** people working now.`, rows: insights || v.reports ? rows.filter((r) => r.n).map((r) => [r.name, String(r.n)]) : undefined, links: v.reports ? [{ label: "Reports", href: "/reports" }] : undefined };
  }

  if (/(open|vacan).*(role|job|position)|hiring|candidates/.test(q)) {
    const open = await dbClient.db.select({ id: Jobs.id, title: Jobs.title, closeAt: Jobs.closeAt }).from(Jobs).where(eq(Jobs.status, "OPEN")).orderBy(Jobs.closeAt);
    const counts = recruiter && open.length
      ? new Map((await dbClient.db.select({ id: JobApplications.jobId, n: sql<number>`count(*)::int` }).from(JobApplications).where(and(inArray(JobApplications.jobId, open.map((j) => j.id)), ne(JobApplications.stage, "REJECTED"))).groupBy(JobApplications.jobId)).map((r) => [r.id, r.n]))
      : new Map<string, number>();
    return {
      text: open.length ? `${open.length} open role${open.length === 1 ? "" : "s"}:` : "No roles are open right now.",
      rows: open.map((j) => [j.title, `closes ${String(j.closeAt).slice(0, 10)}${recruiter ? ` · ${counts.get(j.id) ?? 0} candidates` : ""}`]),
      links: [recruiter ? { label: "Jobs & candidates", href: "/recruitment/jobs" } : { label: "Careers page", href: "/careers" }],
    };
  }

  if (/polic|sign/.test(q)) {
    if (!me) return { text: "Policies are signed by staff with an employee record.", links: [{ label: "Policies", href: "/policies" }] };
    const [pols, acks] = await Promise.all([
      dbClient.db.select({ id: Policies.id, title: Policies.title, version: Policies.version }).from(Policies).where(and(eq(Policies.mandatory, true), isNotNull(Policies.publishedAt))),
      dbClient.db.select().from(PolicyAcks).where(eq(PolicyAcks.employeeId, me.id)),
    ]);
    const missing = pols.filter((p) => !acks.some((a) => a.policyId === p.id && a.version === p.version));
    return { text: missing.length ? `You still need to read and sign: ${missing.map((p) => `**${p.title}**`).join(", ")}.` : "You've signed every mandatory policy. Thank you!", links: [{ label: "Policies", href: "/policies" }] };
  }

  for (const [re, text, label, href] of HOW) if (re.test(q)) return { text, links: [{ label, href }] };

  return {
    text: "I can help with your pay and leave, who's away, policies, letters, loans, welfare and how things work in YPF People" + (insights ? ", plus probations, contracts, hiring and headcount" : "") + (v.pay && g.hrInsights ? ", and payroll cost" : "") + ". Try one of these:",
    followUps: ["Why is my pay different this month?", "How much leave do I have?", "How do I get a letter for a visa?", ...(insights ? ["Whose contracts end soon?", "Who's due for probation confirmation?"] : []), ...(v.pay && g.hrInsights ? ["What did last month's payroll cost?"] : [])],
  };
}

/** What YPF People is connected to, as it actually stands. */
export async function integrations(v: Viewer) {
  needStaff(v);
  return [
    { id: "finance", name: "YPF Finance", purpose: "Budget checks, payroll cost journals, advances clearance on exit", status: "CONNECTED" as const },
    { id: "ums", name: "YPF UMS", purpose: "One login for all YPF apps; roles and board oversight", status: "CONNECTED" as const },
    { id: "email", name: "Email (SMTP)", purpose: "Offers, candidate updates, case alerts and automation reminders", status: "CONNECTED" as const },
    { id: "google", name: "Google Calendar & Meet", purpose: "Interview invitations with video links (interviews are booked in People for now)", status: "NOT_CONNECTED" as const },
    { id: "sms", name: "SMS / WhatsApp", purpose: "Interview reminders and urgent staff alerts", status: "NOT_CONNECTED" as const },
    { id: "jobboards", name: "Jobberman & LinkedIn", purpose: "Post jobs from the careers page", status: "NOT_CONNECTED" as const },
    { id: "gra", name: "GRA and SSNIT portals", purpose: "Monthly PAYE return and SSNIT schedule (file download from the pay run, upload on the portal)", status: "FILE_EXPORT" as const },
  ];
}

