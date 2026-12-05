/**
 * YPF People staff records: the organisation (departments, grades, positions),
 * employees, job changes and salary account changes.
 *
 * The rules the People app was built against (its demo, lib/mock/hr.ts):
 *  · personal details are for the person and HR; pay and bank details for the
 *    person, HR managers, payroll and the executive (COMPENSATION_READ)
 *  · every pay change goes through an approved job change, decided by someone
 *    other than whoever proposed it, with the approval PIN
 *  · a salary account change is checked by someone else (never the person),
 *    who says how they checked it; pay goes there after the cooling-off period
 *  · restricted values are stored encrypted and never written to the audit log
 */
import { randomUUID } from "crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { Projects } from "@/db/schema/activities";
import { ApiError } from "@/shared/types";
import {
  CoreRoles,
  evaluate,
  isActive,
  getFieldEncryptor,
  moduleAuditEvents,
  hasFreshApproval,
  loadSubject,
  nextDocumentNumber,
  recordAuditEvent,
  verifyAuditChain,
  type Actor,
  type DbOrTx,
  type RequestContext,
  type SessionAuthState,
} from "@/modules/core/public";
import { HrPermissions as P } from "../policies";
import {
  BankChanges,
  Departments,
  Employees,
  Grades,
  JobChanges,
  PeopleSettings,
  Positions,
  AttendancePolicy,
  type EmergencyContact,
  type FundingSplit,
} from "../db/schema";
import {
  ALLOWANCES,
  DEFAULT_PEOPLE_SETTINGS,
  MONEY,
  checkAccountNumber,
  checkSplit,
  cmpMoney,
  maskNumber,
  money,
  sumMoney,
} from "../domain/records";

// ─── Who's asking ───────────────────────────────────────────────────────────

export interface Viewer {
  constituentId: string;
  /** Their own employee record, if they have one. */
  employeeId: string | null;
  /** Holds a People permission of any kind. */
  staff: boolean;
  read: boolean;
  /** HR: creates and changes records, sees personal details (hr.manager, hr.officer). */
  manage: boolean;
  /** Sees salaries and bank details. */
  pay: boolean;
  approveJobChange: boolean;
  settings: boolean;
  rolesRequest: boolean;
  audit: boolean;
  summary: boolean;
  /** HR approves timesheets (hr.manager, hr.officer). */
  timesheets: boolean;
  attendance: boolean;
  recruit: boolean;
  approveRequisition: boolean;
  approveOffer: boolean;
  payrollPrepare: boolean;
  payrollApproveHr: boolean;
  payrollApprove: boolean;
  cases: boolean;
  breakGlass: boolean;
  reports: boolean;
  /**
   * The UMS super admin: views every People page HR sees, read-only (never
   * case files). Opens reads only; every change still needs its own right.
   */
  viewAll: boolean;
  /** People roles held today (hr.manager, hr.executive, …), for rules tied to a role. */
  roles: string[];
}

export async function viewerFor(constituentId: string, legacyRoles: string[] = []): Promise<Viewer> {
  const subject = await loadSubject(constituentId, legacyRoles);
  const holds = (p: string) => evaluate(subject, p).allowed;
  const [me] = await dbClient.db.select({ id: Employees.id }).from(Employees).where(eq(Employees.constituentId, constituentId));
  const v = {
    constituentId,
    employeeId: me?.id ?? null,
    read: holds(P.RECORDS_READ),
    manage: holds(P.RECORDS_MANAGE),
    pay: holds(P.COMPENSATION_READ),
    approveJobChange: holds(P.JOB_CHANGE_APPROVE),
    settings: holds(P.SETTINGS),
    rolesRequest: holds(P.ROLES_REQUEST),
    audit: holds(P.AUDIT_READ),
    summary: holds(P.SUMMARY_READ),
    timesheets: holds(P.TIMESHEETS_APPROVE),
    attendance: holds(P.ATTENDANCE_READ),
    recruit: holds(P.RECRUIT),
    approveRequisition: holds(P.REQUISITION_APPROVE),
    approveOffer: holds(P.OFFER_APPROVE),
    payrollPrepare: holds(P.PAYROLL_PREPARE),
    payrollApproveHr: holds(P.PAYROLL_APPROVE_HR),
    payrollApprove: holds(P.PAYROLL_APPROVE),
    cases: holds(P.CASES_MANAGE),
    breakGlass: holds(P.CASES_BREAK_GLASS_APPROVE),
    reports: holds(P.REPORTS),
  };
  const now = new Date();
  const viewAll = subject.grants.some((g) => g.role === CoreRoles.OVERSIGHT_ADMIN && isActive(g, now)) && v.read;
  const roles = [...new Set(subject.grants.filter((g) => g.role.startsWith("hr.") && isActive(g, now)).map((g) => g.role))];
  const staff = Boolean(me) || holds(P.SELF_SERVICE) || Object.values(v).some((x) => x === true);
  return { ...v, viewAll, roles, staff };
}

export function needStaff(v: Viewer) {
  if (!v.staff) throw new ApiError("YPF People is for YPF staff. Ask HR to add you.", 403, "NOT_STAFF");
}
/** Holds one of these People roles. */
export const hasRole = (v: Viewer, ...roles: string[]) => roles.some((r) => v.roles.includes(r));

export function needManage(v: Viewer) {
  if (!v.manage) throw new ApiError("Only HR can change staff records", 403, "FORBIDDEN");
}
export function needPin(auth: SessionAuthState, why = "Enter your approval PIN to continue.") {
  if (!hasFreshApproval(auth)) throw new ApiError(why, 403, "PIN_REQUIRED");
}

// ─── Encryption ─────────────────────────────────────────────────────────────

const CTX = {
  personal: "hr.employees.personal",
  pay: "hr.employees.pay",
  bank: "hr.employees.bank",
  bankBidx: "hr.employees.bank_number",
  jobChangePay: "hr.job_changes.pay",
  bankChange: "hr.bank_changes.number",
} as const;

type Personal = { dob: string; ghanaCard: string; ssnitNo: string | null; tin: string | null };
type Pay = { basic: string; allowances: { code: string; amount: string }[] };
type Bank = { kind: "BANK" | "MOMO"; provider: string; accountName: string; number: string };

const seal = (value: unknown, ctx: string) => getFieldEncryptor().encrypt(JSON.stringify(value), ctx);
async function unseal<T>(envelope: string | null, ctx: string): Promise<T | null> {
  if (!envelope) return null;
  return JSON.parse(await getFieldEncryptor().decrypt(envelope, ctx)) as T;
}
/** Starting pay sealed the way staff records keep it (for an employee made from a signed offer). */
export const sealPay = (p: Pay) => seal(checkPay(p), CTX.pay);
/** Reads a staff record's pay (callers check who may see it). */
export const openPay = (payEnc: string | null) => unseal<Pay>(payEnc, CTX.pay);
/** Reads a staff record's salary account and personal details (callers check who may see them). */
export const openBank = (bankEnc: string | null) => unseal<Bank>(bankEnc, CTX.bank);
export const openPersonal = (personalEnc: string | null) => unseal<Personal>(personalEnc, CTX.personal);
export const openJobChangePay = (payEnc: string | null) => unseal<{ from: string; to: string }>(payEnc, CTX.jobChangePay);
const accountIndex = (n: string) => getFieldEncryptor().blindIndex(n, CTX.bankBidx);

// ─── Settings ───────────────────────────────────────────────────────────────

type Settings = typeof DEFAULT_PEOPLE_SETTINGS;

export async function getSettings(db: DbOrTx = dbClient.db): Promise<Settings & { attendance: Record<string, unknown> }> {
  const [row] = await db.select().from(PeopleSettings).where(eq(PeopleSettings.id, 1));
  const stored = (row?.value ?? {}) as Partial<Record<keyof Settings, Record<string, unknown>>>;
  const merged = Object.fromEntries(
    Object.entries(DEFAULT_PEOPLE_SETTINGS).map(([k, def]) => [k, { ...def, ...(stored[k as keyof Settings] ?? {}) }]),
  ) as unknown as Settings;
  const [policy] = await db.select().from(AttendancePolicy).where(eq(AttendancePolicy.id, 1));
  const attendance = {
    requirePhoto: policy?.requirePhoto ?? true,
    requireLocation: policy?.requireLocation ?? true,
    officeRadiusM: policy?.officeRadiusM ?? 150,
    maxAccuracyM: policy?.maxAccuracyM ?? 100,
    keepPhotosDays: policy?.keepPhotosDays ?? 30,
    lateAfter: policy?.lateAfter ?? "09:15",
  };
  return { ...merged, attendance };
}

export type PeopleSettingsSection = "organisation" | "approvals" | "security" | "gtai" | "attendance";

/** HR Manager only, with the approval PIN and a reason; each change is audited. */
export async function updateSettings(
  v: Viewer,
  section: PeopleSettingsSection,
  patch: Record<string, unknown>,
  reason: string,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
) {
  if (!v.settings) throw new ApiError("Only the HR Manager changes People settings", 403, "FORBIDDEN");
  if (reason.trim().length < 5) throw new ApiError("Say why you're changing this", 422);
  if (section === "attendance") throw new ApiError("Change clock-in rules under Attendance", 422);
  const current = await getSettings();
  const before = current[section] as Record<string, unknown>;
  const allowed = Object.keys(DEFAULT_PEOPLE_SETTINGS[section]);
  const unknown = Object.keys(patch).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new ApiError(`Unknown setting: ${unknown.join(", ")}`, 422);
  for (const [k, val] of Object.entries(patch)) {
    const def = (DEFAULT_PEOPLE_SETTINGS[section] as Record<string, unknown>)[k];
    if (typeof val !== typeof def) throw new ApiError(`${k} must be a ${typeof def}`, 422);
  }
  const changed = Object.entries(patch).filter(([k, val]) => JSON.stringify(before[k]) !== JSON.stringify(val));
  if (!changed.length) throw new ApiError("Nothing changed", 422);
  if (section === "security") {
    const s = { ...before, ...patch } as Settings["security"];
    if (s.bankCoolingHours < 24 || s.bankCoolingHours > 168) throw new ApiError("The salary account waiting time is 24 to 168 hours", 422);
  }
  needPin(auth);
  await dbClient.db.transaction(async (tx) => {
    const [row] = await tx.select().from(PeopleSettings).where(eq(PeopleSettings.id, 1));
    const value = { ...(row?.value ?? {}), [section]: { ...before, ...patch } };
    await tx
      .insert(PeopleSettings)
      .values({ id: 1, value, updatedBy: v.constituentId })
      .onConflictDoUpdate({ target: PeopleSettings.id, set: { value, updatedBy: v.constituentId, updatedAt: new Date() } });
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: "settings.changed",
      resource: { type: "hr_settings", id: section },
      before: Object.fromEntries(changed.map(([k]) => [k, before[k]])),
      after: Object.fromEntries(changed),
      reason: reason.trim(),
      request,
    });
  });
}

// ─── Organisation ───────────────────────────────────────────────────────────

type ProjectName = (id: string | null) => string;
export async function projectNames(): Promise<ProjectName> {
  const rows = await dbClient.db.select({ id: Projects.id, name: Projects.title }).from(Projects);
  const m = new Map(rows.map((r) => [r.id, r.name]));
  return (id) => (id ? (m.get(id) ?? "Programme") : "General / admin");
}

export async function listDepartments(v: Viewer) {
  needStaff(v);
  return dbClient.db.select({ id: Departments.id, name: Departments.name, headEmployeeId: Departments.headEmployeeId }).from(Departments).orderBy(asc(Departments.name));
}

export async function saveDepartment(v: Viewer, input: { id?: string; name: string; headEmployeeId?: string | null }, actor: Actor, request?: RequestContext) {
  needManage(v);
  const name = input.name.trim();
  if (name.length < 2) throw new ApiError("Give the department a name", 422);
  return dbClient.db.transaction(async (tx) => {
    const clash = await tx.select({ id: Departments.id }).from(Departments).where(sql`lower(${Departments.name}) = lower(${name})`);
    if (clash.some((c) => c.id !== input.id)) throw new ApiError("There's already a department with that name", 409);
    const values = { name, headEmployeeId: input.headEmployeeId ?? null };
    const [row] = input.id
      ? await tx.update(Departments).set({ ...values, updatedAt: new Date() }).where(eq(Departments.id, input.id)).returning()
      : await tx.insert(Departments).values(values).returning();
    if (!row) throw new ApiError("Department not found", 404);
    await recordAuditEvent(tx, { actor, module: "hr", action: input.id ? "department.updated" : "department.created", resource: { type: "hr_department", id: row.id }, after: values, request });
    return { id: row.id, name: row.name, headEmployeeId: row.headEmployeeId };
  });
}

/** Grades with their pay bands; the bands only for HR and people who see pay. */
export async function listGrades(v: Viewer) {
  needStaff(v);
  const rows = await dbClient.db.select().from(Grades).orderBy(asc(Grades.code));
  const show = v.pay || v.manage;
  return rows.map((g) => ({ id: g.id, code: g.code, name: g.name, min: show ? g.min : "", mid: show ? g.mid : "", max: show ? g.max : "" }));
}

export async function saveGrade(
  v: Viewer,
  input: { id?: string; code: string; name: string; min: string; mid: string; max: string },
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
) {
  needManage(v);
  if (!v.pay) throw new ApiError("Pay bands are set by someone who can see pay (the HR Manager)", 403, "FORBIDDEN");
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,10}$/.test(code)) throw new ApiError("A grade code is up to 10 letters or digits, e.g. G3", 422);
  if (input.name.trim().length < 2) throw new ApiError("Give the grade a name", 422);
  for (const m of [input.min, input.mid, input.max]) if (!MONEY.test(m)) throw new ApiError("Amounts are like 2500.00", 422);
  if (cmpMoney(input.min, input.mid) > 0 || cmpMoney(input.mid, input.max) > 0) throw new ApiError("The band goes minimum ≤ midpoint ≤ maximum", 422);
  needPin(auth);
  return dbClient.db.transaction(async (tx) => {
    const clash = await tx.select({ id: Grades.id }).from(Grades).where(eq(Grades.code, code));
    if (clash.some((c) => c.id !== input.id)) throw new ApiError(`Grade ${code} already exists`, 409);
    const values = { code, name: input.name.trim(), min: money(input.min), mid: money(input.mid), max: money(input.max) };
    const [row] = input.id
      ? await tx.update(Grades).set({ ...values, updatedAt: new Date() }).where(eq(Grades.id, input.id)).returning()
      : await tx.insert(Grades).values(values).returning();
    if (!row) throw new ApiError("Grade not found", 404);
    await recordAuditEvent(tx, { actor, module: "hr", action: input.id ? "grade.updated" : "grade.created", resource: { type: "hr_grade", id: row.id }, metadata: { code }, request });
    return { id: row.id, code: row.code, name: row.name, min: row.min, mid: row.mid, max: row.max };
  });
}

export async function listPositions(v: Viewer) {
  needStaff(v);
  const [rows, depts, grades, holders, project] = await Promise.all([
    dbClient.db.select().from(Positions).orderBy(asc(Positions.title)),
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments),
    dbClient.db.select({ id: Grades.id, code: Grades.code }).from(Grades),
    dbClient.db.select({ positionId: Employees.positionId, name: Employees.name }).from(Employees).where(ne(Employees.status, "TERMINATED")),
    projectNames(),
  ]);
  const dept = new Map(depts.map((d) => [d.id, d.name]));
  const grade = new Map(grades.map((g) => [g.id, g.code]));
  return rows.map((p) => ({
    id: p.id,
    title: p.title,
    departmentId: p.departmentId,
    gradeId: p.gradeId,
    reportsToPositionId: p.reportsToPositionId,
    status: p.status as "FILLED" | "VACANT" | "FROZEN",
    funding: p.funding,
    holder: holders.find((h) => h.positionId === p.id)?.name ?? null,
    departmentName: dept.get(p.departmentId) ?? "",
    gradeCode: grade.get(p.gradeId) ?? "",
    fundingText: p.funding.map((f) => `${project(f.projectId)} ${f.pct}%`).join(", "),
  }));
}

export async function savePosition(
  v: Viewer,
  input: { id?: string; title: string; departmentId: string; gradeId: string; reportsToPositionId?: string | null; status?: "FILLED" | "VACANT" | "FROZEN"; funding?: FundingSplit },
  actor: Actor,
  request?: RequestContext,
) {
  needManage(v);
  if (input.title.trim().length < 2) throw new ApiError("Give the position a title", 422);
  const funding = input.funding ?? [{ projectId: null, pct: 100 }];
  const bad = checkSplit(funding);
  if (bad) throw new ApiError(`Funding: ${bad}`, 422);
  if (input.id && input.reportsToPositionId === input.id) throw new ApiError("A position can't report to itself", 422);
  return dbClient.db.transaction(async (tx) => {
    const values = {
      title: input.title.trim(),
      departmentId: input.departmentId,
      gradeId: input.gradeId,
      reportsToPositionId: input.reportsToPositionId ?? null,
      status: input.status ?? "VACANT",
      funding,
    };
    const [row] = input.id
      ? await tx.update(Positions).set({ ...values, updatedAt: new Date() }).where(eq(Positions.id, input.id)).returning()
      : await tx.insert(Positions).values(values).returning();
    if (!row) throw new ApiError("Position not found", 404);
    await recordAuditEvent(tx, { actor, module: "hr", action: input.id ? "position.updated" : "position.created", resource: { type: "hr_position", id: row.id }, after: values, request });
    return { id: row.id };
  });
}

// ─── Employee views ─────────────────────────────────────────────────────────

type EmployeeRow = typeof Employees.$inferSelect;
type Lookups = {
  dept: Map<string, string>;
  emp: Map<string, string>;
  pos: Map<string, { title: string; gradeId: string }>;
  grade: Map<string, string>;
  pendingBank: Map<string, typeof BankChanges.$inferSelect>;
};

async function lookups(): Promise<Lookups> {
  const [depts, emps, poss, grades, pending] = await Promise.all([
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments),
    dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees),
    dbClient.db.select({ id: Positions.id, title: Positions.title, gradeId: Positions.gradeId }).from(Positions),
    dbClient.db.select({ id: Grades.id, code: Grades.code }).from(Grades),
    dbClient.db.select().from(BankChanges).where(eq(BankChanges.status, "PENDING")),
  ]);
  return {
    dept: new Map(depts.map((d) => [d.id, d.name])),
    emp: new Map(emps.map((e) => [e.id, e.name])),
    pos: new Map(poss.map((p) => [p.id, { title: p.title, gradeId: p.gradeId }])),
    grade: new Map(grades.map((g) => [g.id, g.code])),
    pendingBank: new Map(pending.map((b) => [b.employeeId, b])),
  };
}

const bankChangeView = (c: typeof BankChanges.$inferSelect) => ({
  id: c.id,
  employeeId: c.employeeId,
  kind: c.kind as "BANK" | "MOMO",
  provider: c.provider,
  accountName: c.accountName,
  numberMasked: c.numberMasked,
  requestedAt: c.requestedAt.toISOString(),
  status: c.status as "PENDING" | "APPROVED" | "REJECTED",
  decidedBy: c.decidedBy,
  flags: c.flags,
});

/** What a screen receives: restricted fields only when this viewer may see them. */
async function toView(e: EmployeeRow, l: Lookups, v: Viewer) {
  const self = e.id === v.employeeId;
  const canSeePay = self || v.pay;
  const canSeePersonal = self || v.manage;
  const pos = e.positionId ? l.pos.get(e.positionId) : undefined;
  const [personal, pay, bank] = await Promise.all([
    canSeePersonal ? unseal<Personal>(e.personalEnc, CTX.personal) : null,
    canSeePay ? unseal<Pay>(e.payEnc, CTX.pay) : null,
    e.bankMasked && (canSeePay || canSeePersonal) ? unseal<Bank>(e.bankEnc, CTX.bank) : null,
  ]);
  const pending = canSeePersonal ? l.pendingBank.get(e.id) : undefined;
  return {
    id: e.id,
    employeeNo: e.employeeNo,
    constituentId: e.constituentId,
    name: e.name,
    title: e.title,
    positionId: e.positionId,
    departmentId: e.departmentId,
    managerId: e.managerId,
    status: e.status,
    contractType: e.contractType,
    hireDate: e.hireDate,
    contractEnd: e.contractEnd,
    probationEnd: e.probationEnd,
    terminationDate: e.terminationDate,
    email: e.email,
    phone: e.phone,
    location: e.location,
    photoHue: parseInt(e.id.slice(0, 2), 16) % 360,
    payGroup: e.payGroup,
    programmeSplit: e.programmeSplit,
    emergencyContact: canSeePersonal ? e.emergencyContact : { name: "", relation: "", phone: "" },
    departmentName: l.dept.get(e.departmentId) ?? "",
    managerName: e.managerId ? (l.emp.get(e.managerId) ?? null) : null,
    positionTitle: pos?.title ?? null,
    gradeCode: pos ? (l.grade.get(pos.gradeId) ?? null) : null,
    canSeePay,
    canSeePersonal,
    personal: canSeePersonal ? (personal ?? { dob: "", ghanaCard: "", ssnitNo: null, tin: null }) : null,
    pay:
      canSeePay && pay
        ? {
            basic: pay.basic,
            allowances: pay.allowances.map((a) => ({ ...a, name: ALLOWANCES[a.code]?.name ?? a.code })),
            gross: sumMoney(pay.basic, ...pay.allowances.map((a) => a.amount)),
          }
        : null,
    bank:
      bank && e.bankMasked
        ? {
            kind: bank.kind,
            provider: bank.provider,
            accountName: bank.accountName,
            numberMasked: e.bankMasked,
            activeFrom: e.bankActiveFrom?.toISOString() ?? "",
            usable: !!e.bankActiveFrom && e.bankActiveFrom.getTime() <= Date.now(),
          }
        : null,
    pendingBankChange: pending ? bankChangeView(pending) : null,
  };
}
export type EmployeeView = Awaited<ReturnType<typeof toView>>;

/** Display names for logins (requesters, deciders). */
export async function namesOf(ids: (string | null | undefined)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  const rows = await dbClient.db
    .select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName, preferred: Constituents.preferredName })
    .from(Constituents)
    .where(inArray(Constituents.id, want));
  return new Map(rows.map((c) => [c.id, `${c.preferred || c.first} ${c.last}`.trim()]));
}

async function jobChangeViews(rows: (typeof JobChanges.$inferSelect)[], v: Viewer) {
  const names = await namesOf(rows.flatMap((j) => [j.requestedBy, j.decidedBy]));
  return Promise.all(
    rows.map(async (j) => {
      const showPay = v.pay || j.employeeId === v.employeeId;
      const pay = showPay ? await unseal<{ from: string; to: string }>(j.payEnc, CTX.jobChangePay) : null;
      const from: Record<string, string> = { ...j.fromValues };
      const to: Record<string, string> = { ...j.toValues };
      if (pay) { from.basic = pay.from; to.basic = pay.to; }
      const summary = [
        from.title !== to.title ? `${from.title} → ${to.title}` : null,
        from.grade !== to.grade ? `${from.grade} → ${to.grade}` : null,
        pay ? `basic ${pay.from} → ${pay.to}` : j.payEnc ? "pay change" : null,
        to.contractEnd && to.contractEnd !== from.contractEnd ? `contract to ${to.contractEnd}` : null,
      ].filter(Boolean).join(", ");
      return {
        id: j.id,
        employeeId: j.employeeId,
        type: j.type as "PROMOTION" | "PAY_CHANGE" | "TRANSFER" | "CONTRACT_RENEWAL",
        summary: summary || j.type,
        from,
        to,
        effectiveDate: j.effectiveDate,
        reason: j.reason,
        requestedBy: j.requestedBy,
        requestedByName: names.get(j.requestedBy) ?? null,
        requestedAt: j.requestedAt.toISOString(),
        status: j.status as "PENDING" | "APPROVED" | "REJECTED",
        decidedBy: j.decidedBy,
        decidedByName: j.decidedBy ? (names.get(j.decidedBy) ?? null) : null,
        decidedAt: j.decidedAt?.toISOString() ?? null,
        comment: j.comment,
      };
    }),
  );
}

export async function listEmployees(v: Viewer) {
  needStaff(v);
  const [rows, l] = await Promise.all([dbClient.db.select().from(Employees).orderBy(asc(Employees.name)), lookups()]);
  return Promise.all(rows.map((e) => toView(e, l, v)));
}

export async function getEmployee(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, id));
  if (!e) throw new ApiError("Employee not found", 404);
  const view = await toView(e, await lookups(), v);
  const isMyReport = !!v.employeeId && e.managerId === v.employeeId;
  if (view.pay && e.id !== v.employeeId && (await getSettings()).security.recordPayViews) {
    await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "employee.pay_viewed", resource: { type: "hr_employee", id: e.id }, request });
  }
  const showHistory = e.id === v.employeeId || isMyReport || v.manage || v.pay;
  const history = showHistory
    ? await jobChangeViews(await dbClient.db.select().from(JobChanges).where(eq(JobChanges.employeeId, id)).orderBy(desc(JobChanges.requestedAt)), v)
    : [];
  return { ...view, history, isMyReport };
}

export async function me(v: Viewer) {
  if (!v.employeeId) return null;
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, v.employeeId));
  return e ? toView(e, await lookups(), v) : null;
}

/** Names and titles only, for pickers (relief, panel, managers). */
export async function directory(v: Viewer) {
  needStaff(v);
  return dbClient.db
    .select({ id: Employees.id, constituentId: Employees.constituentId, name: Employees.name, title: Employees.title, departmentId: Employees.departmentId })
    .from(Employees)
    .where(ne(Employees.status, "TERMINATED"))
    .orderBy(asc(Employees.name));
}

export async function whoAmI(v: Viewer) {
  const reports = v.employeeId
    ? (await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Employees).where(and(eq(Employees.managerId, v.employeeId), ne(Employees.status, "TERMINATED"))))[0].n
    : 0;
  return { employeeId: v.employeeId, reports };
}

// ─── Adding and changing staff records ──────────────────────────────────────

const PHONE = /^\+?[\d\s-]{9,16}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type EmployeeInput = {
  name: string;
  title: string;
  email: string;
  phone?: string;
  location?: string;
  departmentId: string;
  positionId?: string | null;
  managerId?: string | null;
  status?: "PRE_HIRE" | "ACTIVE" | "ON_LEAVE" | "NOTICE";
  contractType: "PERMANENT" | "FIXED" | "INTERN" | "NSS" | "CONSULTANT";
  hireDate: string;
  contractEnd?: string | null;
  probationEnd?: string | null;
  payGroup?: "STAFF" | "INTERN_NSS";
  emergencyContact?: EmergencyContact;
  personal?: Partial<Personal>;
  /** Starting pay. After this, pay changes only through an approved job change. */
  pay?: Pay;
};

function checkPay(p: Pay) {
  if (!MONEY.test(p.basic)) throw new ApiError("Check the basic salary (e.g. 3500.00)", 422);
  for (const a of p.allowances) {
    if (!ALLOWANCES[a.code]) throw new ApiError(`Unknown allowance ${a.code}`, 422);
    if (!MONEY.test(a.amount)) throw new ApiError("Check the allowance amounts", 422);
  }
  return { basic: money(p.basic), allowances: p.allowances.map((a) => ({ code: a.code, amount: money(a.amount) })) };
}

function checkPersonal(p: Partial<Personal>): Personal {
  if (p.dob && !DATE.test(p.dob)) throw new ApiError("Date of birth is YYYY-MM-DD", 422);
  if (p.ghanaCard && !/^GHA-\d{9}-\d$/i.test(p.ghanaCard.trim())) throw new ApiError("A Ghana Card number looks like GHA-123456789-0", 422);
  return { dob: p.dob ?? "", ghanaCard: (p.ghanaCard ?? "").trim().toUpperCase(), ssnitNo: p.ssnitNo?.trim() || null, tin: p.tin?.trim() || null };
}

async function checkRefs(db: DbOrTx, input: { departmentId?: string; positionId?: string | null; managerId?: string | null }, selfId?: string) {
  if (input.departmentId) {
    const [d] = await db.select({ id: Departments.id }).from(Departments).where(eq(Departments.id, input.departmentId));
    if (!d) throw new ApiError("Choose a department", 422);
  }
  if (input.positionId) {
    const [p] = await db.select({ id: Positions.id }).from(Positions).where(eq(Positions.id, input.positionId));
    if (!p) throw new ApiError("That position doesn't exist", 422);
  }
  if (input.managerId) {
    if (input.managerId === selfId) throw new ApiError("Someone can't be their own manager", 422);
    const [m] = await db.select({ id: Employees.id }).from(Employees).where(eq(Employees.id, input.managerId));
    if (!m) throw new ApiError("That manager isn't on the staff list", 422);
  }
}

/** HR adds someone. Their YPF login is linked by email when one exists. */
export async function createEmployee(v: Viewer, input: EmployeeInput, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needManage(v);
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  if (name.length < 3) throw new ApiError("Enter their full name", 422);
  if (input.title.trim().length < 2) throw new ApiError("Enter their job title", 422);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError("Check their email address", 422);
  if (input.phone && !PHONE.test(input.phone.trim())) throw new ApiError("Check their phone number", 422);
  if (!DATE.test(input.hireDate)) throw new ApiError("Start date is YYYY-MM-DD", 422);
  if (input.contractType === "FIXED" && !input.contractEnd) throw new ApiError("A fixed-term contract needs an end date", 422);
  if (input.pay && !v.pay) throw new ApiError("Starting pay is set by someone who can see pay (the HR Manager)", 403, "FORBIDDEN");
  const pay = input.pay ? checkPay(input.pay) : null;
  const personal = input.personal ? checkPersonal(input.personal) : null;
  if (pay) needPin(auth, "Enter your approval PIN to set their pay.");

  return dbClient.db.transaction(async (tx) => {
    await checkRefs(tx, input);
    const [login] = await tx.select({ id: Constituents.id }).from(Constituents).where(sql`lower(${Constituents.email}) = ${email}`).limit(1);
    if (login) {
      const [taken] = await tx.select({ id: Employees.id, name: Employees.name }).from(Employees).where(eq(Employees.constituentId, login.id));
      if (taken) throw new ApiError(`${taken.name} already has a staff record with this login`, 409, "ALREADY_STAFF");
    }
    const { number } = await nextDocumentNumber(tx, { docType: "EMP", scope: "GH", width: 4 });
    const [row] = await tx
      .insert(Employees)
      .values({
        employeeNo: number,
        constituentId: login?.id ?? null,
        name,
        title: input.title.trim(),
        email,
        phone: input.phone?.trim() ?? "",
        location: input.location?.trim() || "Accra",
        departmentId: input.departmentId,
        positionId: input.positionId ?? null,
        managerId: input.managerId ?? null,
        status: input.status ?? (input.hireDate > new Date().toISOString().slice(0, 10) ? "PRE_HIRE" : "ACTIVE"),
        contractType: input.contractType,
        hireDate: input.hireDate,
        contractEnd: input.contractEnd ?? null,
        probationEnd: input.probationEnd ?? null,
        payGroup: input.payGroup ?? (input.contractType === "INTERN" || input.contractType === "NSS" ? "INTERN_NSS" : "STAFF"),
        emergencyContact: input.emergencyContact ?? { name: "", relation: "", phone: "" },
        personalEnc: personal ? await seal(personal, CTX.personal) : null,
        payEnc: pay ? await seal(pay, CTX.pay) : null,
        createdBy: v.constituentId,
      })
      .returning();
    if (input.positionId) await tx.update(Positions).set({ status: "FILLED", updatedAt: new Date() }).where(eq(Positions.id, input.positionId));
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: "employee.created",
      resource: { type: "hr_employee", id: row.id },
      after: { employeeNo: number, name, title: row.title, departmentId: row.departmentId, contractType: row.contractType, hireDate: row.hireDate, linkedLogin: Boolean(login), paySet: Boolean(pay) },
      request,
    });
    return { id: row.id, employeeNo: number, linkedLogin: Boolean(login) };
  });
}

export type EmployeeUpdate = Partial<Omit<EmployeeInput, "pay" | "title" | "contractEnd">>;

/** HR changes a record. Title, pay and contract end change only through a job change. */
export async function updateEmployee(v: Viewer, id: string, patch: EmployeeUpdate, actor: Actor, request?: RequestContext) {
  needManage(v);
  if (patch.name !== undefined && patch.name.trim().length < 3) throw new ApiError("Enter their full name", 422);
  if (patch.phone && !PHONE.test(patch.phone.trim())) throw new ApiError("Check their phone number", 422);
  if (patch.hireDate && !DATE.test(patch.hireDate)) throw new ApiError("Start date is YYYY-MM-DD", 422);
  return dbClient.db.transaction(async (tx) => {
    const [e] = await tx.select().from(Employees).where(eq(Employees.id, id));
    if (!e) throw new ApiError("Employee not found", 404);
    if (e.id === v.employeeId && (patch.status || patch.departmentId || patch.managerId !== undefined || patch.positionId !== undefined)) {
      throw new ApiError("Someone else in HR must change your own job details", 403, "SOD_SELF");
    }
    await checkRefs(tx, patch, id);
    const set: Partial<typeof Employees.$inferInsert> = { updatedAt: new Date() };
    const changed: string[] = [];
    const take = <K extends keyof typeof set>(k: K, val: (typeof set)[K] | undefined) => {
      if (val !== undefined) { set[k] = val; changed.push(String(k)); }
    };
    take("name", patch.name?.trim());
    take("email", patch.email?.trim().toLowerCase());
    take("phone", patch.phone?.trim());
    take("location", patch.location?.trim());
    take("departmentId", patch.departmentId);
    take("positionId", patch.positionId);
    take("managerId", patch.managerId);
    take("status", patch.status);
    take("contractType", patch.contractType);
    take("hireDate", patch.hireDate);
    take("probationEnd", patch.probationEnd);
    take("payGroup", patch.payGroup);
    take("emergencyContact", patch.emergencyContact);
    if (patch.personal) {
      const before = (await unseal<Personal>(e.personalEnc, CTX.personal)) ?? { dob: "", ghanaCard: "", ssnitNo: null, tin: null };
      set.personalEnc = await seal(checkPersonal({ ...before, ...patch.personal }), CTX.personal);
      changed.push(...Object.keys(patch.personal).map((k) => `personal.${k}`));
    }
    if (!changed.length) throw new ApiError("Nothing changed", 422);
    await tx.update(Employees).set(set).where(eq(Employees.id, id));
    if (patch.positionId && patch.positionId !== e.positionId) {
      await tx.update(Positions).set({ status: "FILLED", updatedAt: new Date() }).where(eq(Positions.id, patch.positionId));
    }
    // Restricted values never go in the audit log: only which fields changed.
    await recordAuditEvent(tx, { actor, module: "hr", action: "employee.updated", resource: { type: "hr_employee", id }, metadata: { fields: changed }, request });
    return { id };
  });
}

/** Your own contact details and emergency contact. */
export async function updateMyContact(v: Viewer, input: { phone: string; emergencyName: string; emergencyRelation: string; emergencyPhone: string }, actor: Actor, request?: RequestContext) {
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  if (!PHONE.test(input.phone.trim())) throw new ApiError("Check your phone number", 422);
  if (input.emergencyPhone.trim() && !PHONE.test(input.emergencyPhone.trim())) throw new ApiError("Check your emergency contact's number", 422);
  const contact = { name: input.emergencyName.trim(), relation: input.emergencyRelation.trim(), phone: input.emergencyPhone.trim() };
  await dbClient.db.transaction(async (tx) => {
    await tx.update(Employees).set({ phone: input.phone.trim(), emergencyContact: contact, updatedAt: new Date() }).where(eq(Employees.id, v.employeeId!));
    await recordAuditEvent(tx, { actor, module: "hr", action: "employee.contact_updated", resource: { type: "hr_employee", id: v.employeeId! }, request });
  });
}

/** HR's standing split of someone's hours across programmes (percentages add to 100). */
export async function setProgrammeSplit(v: Viewer, employeeId: string, split: FundingSplit | null, actor: Actor, request?: RequestContext) {
  needManage(v);
  if (split) {
    const bad = checkSplit(split);
    if (bad) throw new ApiError(bad, 422);
  }
  await dbClient.db.transaction(async (tx) => {
    const [e] = await tx.update(Employees).set({ programmeSplit: split, updatedAt: new Date() }).where(eq(Employees.id, employeeId)).returning({ id: Employees.id });
    if (!e) throw new ApiError("Employee not found", 404);
    await recordAuditEvent(tx, { actor, module: "hr", action: "employee.programme_split_set", resource: { type: "hr_employee", id: employeeId }, after: split, request });
  });
}

// ─── Job changes ────────────────────────────────────────────────────────────

export type JobChangeInput = {
  employeeId: string;
  type: "PROMOTION" | "PAY_CHANGE" | "TRANSFER" | "CONTRACT_RENEWAL";
  title?: string;
  gradeId?: string;
  basic?: string;
  contractEnd?: string;
  effectiveDate: string;
  reason: string;
};

/** Their manager or HR proposes; never for yourself. */
export async function requestJobChange(v: Viewer, input: JobChangeInput, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, input.employeeId));
  if (!e) throw new ApiError("Employee not found", 404);
  if (e.id === v.employeeId) throw new ApiError("You can't propose a change for yourself", 403, "SOD_SELF");
  if (!(v.manage || (v.employeeId && e.managerId === v.employeeId))) throw new ApiError("Only their manager or HR can propose this", 403, "FORBIDDEN");
  if (input.basic && !MONEY.test(input.basic)) throw new ApiError("Check the new basic salary", 422);
  if (input.reason.trim().length < 10) throw new ApiError("Explain why (a sentence or two)", 422);
  if (!DATE.test(input.effectiveDate)) throw new ApiError("Effective date is YYYY-MM-DD", 422);
  if (input.contractEnd && !DATE.test(input.contractEnd)) throw new ApiError("Contract end is YYYY-MM-DD", 422);

  const pos = e.positionId ? (await dbClient.db.select().from(Positions).where(eq(Positions.id, e.positionId)))[0] : undefined;
  const grades = await dbClient.db.select().from(Grades);
  const currentGrade = grades.find((g) => g.id === pos?.gradeId);
  const newGrade = grades.find((g) => g.id === (input.gradeId ?? pos?.gradeId));
  if (input.gradeId && !newGrade) throw new ApiError("That grade doesn't exist", 422);
  if (input.basic && newGrade && (cmpMoney(input.basic, newGrade.min) < 0 || cmpMoney(input.basic, newGrade.max) > 0)) {
    throw new ApiError(`GHS ${money(input.basic)} is outside the ${newGrade.code} band (${newGrade.min}–${newGrade.max}). Choose a different grade or amount.`, 422, "OUT_OF_BAND");
  }
  const from: Record<string, string> = { title: e.title, grade: currentGrade?.code ?? "" };
  const to: Record<string, string> = { title: input.title?.trim() || e.title, grade: newGrade?.code ?? from.grade };
  if (input.contractEnd) { from.contractEnd = e.contractEnd ?? "none"; to.contractEnd = input.contractEnd; }
  if (from.title === to.title && from.grade === to.grade && !input.basic && !input.contractEnd) throw new ApiError("Nothing would change", 422);
  let payEnc: string | null = null;
  if (input.basic) {
    const current = await unseal<Pay>(e.payEnc, CTX.pay);
    payEnc = await seal({ from: current?.basic ?? "0.00", to: money(input.basic) }, CTX.jobChangePay);
  }
  return dbClient.db.transaction(async (tx) => {
    const [pending] = await tx.select({ id: JobChanges.id }).from(JobChanges).where(and(eq(JobChanges.employeeId, e.id), eq(JobChanges.status, "PENDING")));
    if (pending) throw new ApiError("A job change for them is already waiting for a decision", 409, "ALREADY_PENDING");
    const [row] = await tx
      .insert(JobChanges)
      .values({ employeeId: e.id, type: input.type, fromValues: from, toValues: { ...to, ...(input.gradeId ? { gradeId: input.gradeId } : {}) }, payEnc, effectiveDate: input.effectiveDate, reason: input.reason.trim(), requestedBy: v.constituentId })
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "job_change.requested", resource: { type: "hr_job_change", id: row.id }, metadata: { employeeId: e.id, type: input.type, touchesPay: Boolean(payEnc) }, reason: row.reason, request });
    return { id: row.id };
  });
}

export async function listJobChanges(v: Viewer, status?: "PENDING" | "APPROVED" | "REJECTED") {
  needStaff(v);
  const where = status ? eq(JobChanges.status, status) : undefined;
  const rows = await dbClient.db.select().from(JobChanges).where(where).orderBy(desc(JobChanges.requestedAt)).limit(200);
  const mine = v.employeeId
    ? new Set((await dbClient.db.select({ id: Employees.id }).from(Employees).where(eq(Employees.managerId, v.employeeId))).map((r) => r.id))
    : new Set<string>();
  const visible = rows.filter((j) => v.manage || v.pay || v.approveJobChange || j.requestedBy === v.constituentId || mine.has(j.employeeId) || j.employeeId === v.employeeId);
  return jobChangeViews(visible, v);
}

/** The HR Manager decides, never on one they proposed, with the approval PIN. */
export async function decideJobChange(v: Viewer, id: string, decision: "APPROVE" | "REJECT", comment: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  if (!v.approveJobChange) throw new ApiError("Only the HR Manager approves job changes", 403, "FORBIDDEN");
  if (decision === "REJECT" && comment.trim().length < 3) throw new ApiError("Say why", 422);
  return dbClient.db.transaction(async (tx) => {
    const [j] = await tx.select().from(JobChanges).where(eq(JobChanges.id, id)).for("update");
    if (!j || j.status !== "PENDING") throw new ApiError("This isn't waiting for a decision", 409);
    if (j.requestedBy === v.constituentId) throw new ApiError("Someone other than the person who proposed it must approve", 403, "SOD_SELF");
    const [e] = await tx.select().from(Employees).where(eq(Employees.id, j.employeeId));
    if (e.id === v.employeeId) throw new ApiError("Someone else must decide a change to your own job", 403, "SOD_SELF");
    needPin(auth);
    const now = new Date();
    await tx.update(JobChanges).set({ status: decision === "APPROVE" ? "APPROVED" : "REJECTED", decidedBy: v.constituentId, decidedAt: now, comment: comment.trim() || null }).where(eq(JobChanges.id, id));
    if (decision === "APPROVE") {
      const set: Partial<typeof Employees.$inferInsert> = { title: j.toValues.title, updatedAt: now };
      if (j.toValues.contractEnd) set.contractEnd = j.toValues.contractEnd;
      const change = await unseal<{ from: string; to: string }>(j.payEnc, CTX.jobChangePay);
      if (change) {
        const current = (await unseal<Pay>(e.payEnc, CTX.pay)) ?? { basic: "0.00", allowances: [] };
        set.payEnc = await seal({ ...current, basic: change.to }, CTX.pay);
      }
      await tx.update(Employees).set(set).where(eq(Employees.id, e.id));
      if (j.toValues.gradeId && e.positionId) await tx.update(Positions).set({ gradeId: j.toValues.gradeId, updatedAt: now }).where(eq(Positions.id, e.positionId));
    }
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: decision === "APPROVE" ? "job_change.approved" : "job_change.declined",
      resource: { type: "hr_job_change", id },
      metadata: { employeeId: e.id },
      reason: comment.trim() || undefined,
      request,
    });
    return { id, status: decision === "APPROVE" ? "APPROVED" : "REJECTED" };
  });
}

// ─── Salary account changes ─────────────────────────────────────────────────

/** Your bank or MoMo details for salary: HR checks it, and pay waits for the cooling-off period. */
export async function requestBankChange(
  v: Viewer,
  input: { kind: "BANK" | "MOMO"; provider: string; number: string; accountName: string },
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
) {
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  let n: string;
  try {
    n = checkAccountNumber(input.kind, input.number);
  } catch (err) {
    throw new ApiError((err as Error).message, 422);
  }
  if (input.provider.trim().length < 2) throw new ApiError("Which bank or network?", 422);
  if (input.accountName.trim().length < 3) throw new ApiError("Enter the name on the account", 422);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, v.employeeId));
  needPin(auth);
  const bidx = accountIndex(n);
  const flags: string[] = [];
  const others = await dbClient.db.select({ name: Employees.name }).from(Employees).where(and(eq(Employees.bankBidx, bidx), ne(Employees.id, e.id)));
  if (others.length) flags.push(`This account is already used by ${others.map((o) => o.name).join(", ")}.`);
  const first = e.name.split(" ")[0].toUpperCase();
  if (!input.accountName.toUpperCase().includes(first)) flags.push(`The account name "${input.accountName.trim()}" doesn't look like ${e.name}.`);
  return dbClient.db.transaction(async (tx) => {
    const [pending] = await tx.select({ id: BankChanges.id }).from(BankChanges).where(and(eq(BankChanges.employeeId, e.id), eq(BankChanges.status, "PENDING")));
    if (pending) throw new ApiError("A change is already waiting for HR", 409, "ALREADY_PENDING");
    const [row] = await tx
      .insert(BankChanges)
      .values({
        employeeId: e.id,
        kind: input.kind,
        provider: input.provider.trim(),
        accountName: input.accountName.trim().toUpperCase(),
        numberEnc: await getFieldEncryptor().encrypt(n, CTX.bankChange),
        numberMasked: maskNumber(n),
        numberBidx: bidx,
        flags,
        requestedBy: v.constituentId,
      })
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "employee.bank_change_requested", resource: { type: "hr_bank_change", id: row.id }, metadata: { employeeId: e.id, provider: row.provider, number: row.numberMasked, flags: flags.length }, request });
    return bankChangeView(row);
  });
}

export async function listBankChanges(v: Viewer) {
  if (!v.manage) throw new ApiError("Only HR checks salary account changes", 403, "FORBIDDEN");
  const rows = await dbClient.db.select().from(BankChanges).orderBy(desc(BankChanges.requestedAt)).limit(200);
  return rows.map(bankChangeView);
}

/** HR checks it with the person (never their own) and says how. */
export async function decideBankChange(v: Viewer, id: string, decision: "APPROVE" | "REJECT", note: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needManage(v);
  if (note.trim().length < 8) throw new ApiError("Say how you checked it (for example, called them on the number on file)", 422);
  const hours = (await getSettings()).security.bankCoolingHours;
  return dbClient.db.transaction(async (tx) => {
    const [c] = await tx.select().from(BankChanges).where(eq(BankChanges.id, id)).for("update");
    if (!c || c.status !== "PENDING") throw new ApiError("This isn't waiting for a decision", 409);
    if (c.employeeId === v.employeeId || c.requestedBy === v.constituentId) throw new ApiError("Someone else must approve a change to your own salary account", 403, "SOD_SELF");
    needPin(auth);
    const now = new Date();
    await tx.update(BankChanges).set({ status: decision === "APPROVE" ? "APPROVED" : "REJECTED", decidedBy: v.constituentId, decidedAt: now, note: note.trim() }).where(eq(BankChanges.id, id));
    let activeFrom: Date | null = null;
    if (decision === "APPROVE") {
      const number = await getFieldEncryptor().decrypt(c.numberEnc, CTX.bankChange);
      activeFrom = new Date(now.getTime() + hours * 3_600_000);
      await tx
        .update(Employees)
        .set({
          bankEnc: await seal({ kind: c.kind as Bank["kind"], provider: c.provider, accountName: c.accountName, number } satisfies Bank, CTX.bank),
          bankMasked: c.numberMasked,
          bankBidx: c.numberBidx,
          bankActiveFrom: activeFrom,
          updatedAt: now,
        })
        .where(eq(Employees.id, c.employeeId));
    }
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: decision === "APPROVE" ? "employee.bank_change_approved" : "employee.bank_change_rejected",
      resource: { type: "hr_bank_change", id },
      metadata: { employeeId: c.employeeId, number: c.numberMasked, activeFrom: activeFrom?.toISOString() ?? null },
      reason: note.trim(),
      request,
    });
    return { id, status: decision === "APPROVE" ? "APPROVED" : "REJECTED", activeFrom: activeFrom?.toISOString() ?? null };
  });
}

/** For the notifications feed and inbox: what's waiting, per viewer. */
export async function pendingCounts(v: Viewer) {
  const [jc, bc] = await Promise.all([
    v.approveJobChange ? dbClient.db.select({ id: JobChanges.id, requestedBy: JobChanges.requestedBy }).from(JobChanges).where(eq(JobChanges.status, "PENDING")) : [],
    v.manage ? dbClient.db.select({ id: BankChanges.id, employeeId: BankChanges.employeeId }).from(BankChanges).where(eq(BankChanges.status, "PENDING")) : [],
  ]);
  return {
    jobChanges: jc.filter((j) => j.requestedBy !== v.constituentId).length,
    bankChanges: bc.filter((b) => b.employeeId !== v.employeeId).length,
  };
}


// ─── Audit trail ────────────────────────────────────────────────────────────

const LABEL: Record<string, string> = {
  hr_employee: "Employee",
  hr_job_change: "Job change",
  hr_bank_change: "Salary account",
  hr_department: "Department",
  hr_grade: "Grade",
  hr_position: "Position",
  hr_settings: "Settings",
};

/** People's audit log, newest first (HR Manager and auditors). Restricted values were never written to it. */
export async function hrAuditLog(v: Viewer, limit = 500) {
  if (!v.audit) throw new ApiError("You don't have permission to read the People audit log", 403, "FORBIDDEN");
  const rows = await moduleAuditEvents("hr", limit);
  const people = [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x))];
  const names = people.length
    ? new Map((await dbClient.db.select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, people))).map((c) => [c.id, `${c.first} ${c.last}`]))
    : new Map<string, string>();
  const staff = new Map((await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees)).map((e) => [e.id, e.name]));
  const chain = await verifyAuditChain();
  return {
    intact: chain.ok,
    events: rows.map((e) => {
      const meta = (e.metadata ?? {}) as Record<string, unknown>;
      const empId = e.resourceType === "hr_employee" ? e.resourceId : typeof meta.employeeId === "string" ? meta.employeeId : null;
      const who = empId ? staff.get(empId) : null;
      const detail = [
        Array.isArray(meta.fields) ? `changed ${meta.fields.join(", ")}` : null,
        typeof meta.number === "string" ? `${meta.provider ?? ""} ${meta.number}`.trim() : null,
        typeof meta.type === "string" ? String(meta.type).toLowerCase().replace(/_/g, " ") : null,
        typeof meta.code === "string" ? meta.code : null,
      ].filter(Boolean).join(" · ");
      return {
        id: e.id,
        at: e.occurredAt.toISOString(),
        actor: e.actorId ?? "system",
        actorName: e.actorId ? (names.get(e.actorId) ?? e.actorLabel ?? "Someone") : (e.actorLabel ?? "System"),
        action: e.action,
        target: who ?? `${LABEL[e.resourceType ?? ""] ?? e.resourceType ?? ""}${e.resourceType === "hr_settings" ? `: ${e.resourceId}` : ""}`,
        detail: detail || null,
        reason: e.reason,
        hash: e.hash ?? "",
      };
    }),
  };
}

// ─── Staff import (CSV) ─────────────────────────────────────────────────────

/** One row of the staff list as HR has it (column names in the People import screen). */
export type ImportRow = {
  name: string;
  title: string;
  email: string;
  phone?: string;
  department: string;
  position?: string;
  /** Their manager's email (someone in this file or already on the staff list). */
  managerEmail?: string;
  contract: string;
  startDate: string;
  contractEnd?: string;
  probationEnd?: string;
  location?: string;
  dob?: string;
  ghanaCard?: string;
  ssnitNo?: string;
  tin?: string;
  basic?: string;
};

const CONTRACT_WORDS: Record<string, EmployeeInput["contractType"]> = {
  permanent: "PERMANENT",
  "fixed-term": "FIXED",
  "fixed term": "FIXED",
  fixed: "FIXED",
  contract: "FIXED",
  intern: "INTERN",
  internship: "INTERN",
  nss: "NSS",
  "national service": "NSS",
  consultant: "CONSULTANT",
};

/** YYYY-MM-DD or DD/MM/YYYY (how Ghana writes dates) → YYYY-MM-DD. */
function importDate(raw: string | undefined): string | null | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  if (DATE.test(s)) return s;
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  if (!m) return null;
  const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) ? null : iso;
}

export type ImportResult = {
  rows: { row: number; name: string; email: string; errors: string[]; notes: string[] }[];
  ok: boolean;
  newDepartments: string[];
  created?: number;
};

/**
 * Checks the whole file and, when `commit` is set and every row is fine, adds
 * everyone in one go (nothing is added if any row has a problem). Departments
 * that don't exist yet are created. Pay needs someone who sees pay, and the PIN.
 */
export async function importEmployees(v: Viewer, rows: ImportRow[], commit: boolean, actor: Actor, auth: SessionAuthState, request?: RequestContext): Promise<ImportResult> {
  needManage(v);
  if (!rows.length) throw new ApiError("The file has no rows", 422);
  if (rows.length > 500) throw new ApiError("Import up to 500 people at a time", 422);
  const hasPay = rows.some((r) => r.basic?.trim());
  if (hasPay && !v.pay) throw new ApiError("Remove the basic salary column, or ask the HR Manager to import: only someone who can see pay sets it", 403, "FORBIDDEN");

  const [depts, positions, staff, logins] = await Promise.all([
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments),
    dbClient.db.select({ id: Positions.id, title: Positions.title, departmentId: Positions.departmentId, status: Positions.status }).from(Positions),
    dbClient.db.select({ id: Employees.id, email: Employees.email, constituentId: Employees.constituentId }).from(Employees),
    dbClient.db
      .select({ id: Constituents.id, email: sql<string>`lower(${Constituents.email})` })
      .from(Constituents)
      .where(inArray(sql`lower(${Constituents.email})`, rows.map((r) => r.email?.trim().toLowerCase() ?? ""))),
  ]);
  const deptByName = new Map(depts.map((d) => [d.name.toLowerCase(), d.id]));
  const loginByEmail = new Map(logins.map((l) => [l.email, l.id]));
  const staffEmails = new Map(staff.map((s) => [s.email.toLowerCase(), s.id]));
  const linked = new Set(staff.map((s) => s.constituentId).filter(Boolean));
  const fileEmails = new Map<string, number>();
  const newDepartments = new Set<string>();
  const usedPositions = new Set<string>();

  const checked = rows.map((r, i) => {
    const errors: string[] = [];
    const notes: string[] = [];
    const name = r.name?.trim() ?? "";
    const email = r.email?.trim().toLowerCase() ?? "";
    if (name.length < 3) errors.push("Full name is missing");
    if (!r.title?.trim()) errors.push("Job title is missing");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("Check the email address");
    else if (fileEmails.has(email)) errors.push(`Same email as row ${fileEmails.get(email)! + 2}`);
    else if (staffEmails.has(email)) errors.push("Already on the staff list");
    fileEmails.set(email, i);
    const login = loginByEmail.get(email);
    if (login && linked.has(login)) errors.push("This YPF login already has a staff record");
    notes.push(login ? "Linked to their YPF login" : "No YPF login yet; links when they sign up with this email");
    if (r.phone?.trim() && !PHONE.test(r.phone.trim())) errors.push("Check the phone number");
    const dept = r.department?.trim() ?? "";
    if (!dept) errors.push("Department is missing");
    else if (!deptByName.has(dept.toLowerCase())) newDepartments.add(dept);
    const contractType = CONTRACT_WORDS[r.contract?.trim().toLowerCase() ?? ""];
    if (!contractType) errors.push(`Contract "${r.contract ?? ""}" isn't one of: permanent, fixed-term, intern, national service, consultant`);
    const hireDate = importDate(r.startDate);
    if (!hireDate) errors.push("Start date is missing or not a date (use YYYY-MM-DD or DD/MM/YYYY)");
    const contractEnd = importDate(r.contractEnd);
    const probationEnd = importDate(r.probationEnd);
    const dob = importDate(r.dob);
    if (contractEnd === null) errors.push("Contract end isn't a date");
    if (probationEnd === null) errors.push("Probation end isn't a date");
    if (dob === null) errors.push("Date of birth isn't a date");
    if (contractType === "FIXED" && !contractEnd) errors.push("A fixed-term contract needs an end date");
    if (r.ghanaCard?.trim() && !/^GHA-\d{9}-\d$/i.test(r.ghanaCard.trim())) errors.push("A Ghana Card number looks like GHA-123456789-0");
    if (r.basic?.trim() && !MONEY.test(r.basic.trim().replace(/,/g, ""))) errors.push("Check the basic salary (e.g. 3500.00)");
    let positionId: string | null = null;
    if (r.position?.trim()) {
      const deptId = deptByName.get(dept.toLowerCase());
      const match = positions.find((p) => p.title.toLowerCase() === r.position!.trim().toLowerCase() && p.status === "VACANT" && !usedPositions.has(p.id) && (!deptId || p.departmentId === deptId));
      if (match) { positionId = match.id; usedPositions.add(match.id); }
      else notes.push(`No vacant "${r.position.trim()}" position; added without a position`);
    }
    return { row: i, name, email, errors, notes, r, login, contractType, hireDate, contractEnd, probationEnd, dob, positionId };
  });
  // Managers: someone in this file or already on the staff list.
  for (const c of checked) {
    const m = c.r.managerEmail?.trim().toLowerCase();
    if (!m) continue;
    if (m === c.email) c.errors.push("Someone can't be their own manager");
    else if (!fileEmails.has(m) && !staffEmails.has(m)) c.errors.push(`Manager ${m} isn't in this file or on the staff list`);
  }

  const ok = checked.every((c) => !c.errors.length);
  const result: ImportResult = {
    rows: checked.map((c) => ({ row: c.row + 2, name: c.name, email: c.email, errors: c.errors, notes: c.notes })),
    ok,
    newDepartments: [...newDepartments],
  };
  if (!commit) return result;
  if (!ok) throw new ApiError("Fix the rows with problems first; nothing was added", 422, "IMPORT_INVALID");
  if (hasPay) needPin(auth, "Enter your approval PIN to import pay.");

  await dbClient.db.transaction(async (tx) => {
    for (const name of newDepartments) {
      const [d] = await tx.insert(Departments).values({ name }).returning();
      deptByName.set(name.toLowerCase(), d.id);
      await recordAuditEvent(tx, { actor, module: "hr", action: "department.created", resource: { type: "hr_department", id: d.id }, after: { name }, metadata: { via: "import" }, request });
    }
    const idByEmail = new Map(staffEmails);
    for (const c of checked) {
      const { number } = await nextDocumentNumber(tx, { docType: "EMP", scope: "GH", width: 4 });
      const personal = c.dob || c.r.ghanaCard || c.r.ssnitNo || c.r.tin ? checkPersonal({ dob: c.dob ?? undefined, ghanaCard: c.r.ghanaCard, ssnitNo: c.r.ssnitNo, tin: c.r.tin }) : null;
      const basic = c.r.basic?.trim().replace(/,/g, "");
      const [row] = await tx
        .insert(Employees)
        .values({
          employeeNo: number,
          constituentId: c.login ?? null,
          name: c.name,
          title: c.r.title.trim(),
          email: c.email,
          phone: c.r.phone?.trim() ?? "",
          location: c.r.location?.trim() || "Accra",
          departmentId: deptByName.get(c.r.department.trim().toLowerCase())!,
          positionId: c.positionId,
          status: c.hireDate! > new Date().toISOString().slice(0, 10) ? "PRE_HIRE" : "ACTIVE",
          contractType: c.contractType!,
          hireDate: c.hireDate!,
          contractEnd: c.contractEnd ?? null,
          probationEnd: c.probationEnd ?? null,
          payGroup: c.contractType === "INTERN" || c.contractType === "NSS" ? "INTERN_NSS" : "STAFF",
          emergencyContact: { name: "", relation: "", phone: "" },
          personalEnc: personal ? await seal(personal, CTX.personal) : null,
          payEnc: basic ? await seal({ basic: money(basic), allowances: [] } satisfies Pay, CTX.pay) : null,
          createdBy: v.constituentId,
        })
        .returning({ id: Employees.id });
      idByEmail.set(c.email, row.id);
      if (c.positionId) await tx.update(Positions).set({ status: "FILLED", updatedAt: new Date() }).where(eq(Positions.id, c.positionId));
    }
    for (const c of checked) {
      const m = c.r.managerEmail?.trim().toLowerCase();
      if (m) await tx.update(Employees).set({ managerId: idByEmail.get(m)! }).where(eq(Employees.id, idByEmail.get(c.email)!));
    }
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: "employee.imported",
      resource: { type: "hr_import", id: randomUUID() },
      metadata: { count: checked.length, newDepartments: [...newDepartments], linkedLogins: checked.filter((c) => c.login).length, paySet: hasPay },
      request,
    });
  });
  return { ...result, created: checked.length };
}
