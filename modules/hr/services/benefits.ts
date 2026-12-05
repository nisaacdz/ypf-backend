/**
 * Benefits and the staff welfare fund (People release 5).
 *
 *  · The catalogue (health cover, provident fund, …) is kept by HR. Staff join
 *    a benefit themselves; dependants' names and dates of birth are encrypted.
 *  · Welfare support is paid at fixed amounts from the welfare policy, so
 *    nobody negotiates: bereavement 1,000, wedding 500, new baby 500, hospital
 *    stay 300 (GHS). The HR Manager decides with their approval PIN, never on
 *    their own request. YPF Finance pays; the payroll team records Finance's
 *    payment reference, which marks it paid.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor, recordAuditEvent, type Actor, type RequestContext, type SessionAuthState } from "@/modules/core/public";
import { BenefitEnrolments, Benefits, Employees, WelfareRequests, type Dependant } from "../db/schema";
import { money } from "../domain/records";
import { todayIso } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { hasRole, namesOf, needPin, needStaff, type Viewer } from "./records";

export const WELFARE_POLICY = { BEREAVEMENT: "1000.00", WEDDING: "500.00", CHILDBIRTH: "500.00", HOSPITAL: "300.00" } as const;
export type WelfareKind = keyof typeof WELFARE_POLICY;
const WELFARE_LABEL: Record<WelfareKind, string> = { BEREAVEMENT: "Bereavement", WEDDING: "Wedding", CHILDBIRTH: "New baby", HOSPITAL: "Hospital stay" };
const RELATIONS = ["Spouse", "Child", "Parent", "Other"];
const CTX = "hr.benefit_enrolments.dependants";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const isHR = (v: Viewer) => hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER);
const isPayroll = (v: Viewer) => hasRole(v, HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER);

const sealDependants = (d: Dependant[]) => (d.length ? getFieldEncryptor().encrypt(JSON.stringify(d), CTX) : Promise.resolve(null));
const openDependants = async (enc: string | null): Promise<Dependant[]> => (enc ? (JSON.parse(await getFieldEncryptor().decrypt(enc, CTX)) as Dependant[]) : []);

export async function benefits(v: Viewer) {
  needStaff(v);
  const hr = isHR(v) || v.viewAll; // the UMS super admin views, read-only
  const seesWelfare = hr || v.pay || isPayroll(v);
  const [catalogue, enrolments, welfare] = await Promise.all([
    dbClient.db.select().from(Benefits).where(eq(Benefits.active, true)).orderBy(Benefits.name),
    hr || v.employeeId
      ? dbClient.db
          .select({ e: BenefitEnrolments, name: Employees.name })
          .from(BenefitEnrolments)
          .innerJoin(Employees, eq(Employees.id, BenefitEnrolments.employeeId))
          .where(hr ? undefined : eq(BenefitEnrolments.employeeId, v.employeeId!))
          .orderBy(Employees.name)
      : Promise.resolve([]),
    seesWelfare || v.employeeId
      ? dbClient.db
          .select({ w: WelfareRequests, name: Employees.name })
          .from(WelfareRequests)
          .innerJoin(Employees, eq(Employees.id, WelfareRequests.employeeId))
          .where(seesWelfare ? undefined : eq(WelfareRequests.employeeId, v.employeeId!))
          .orderBy(desc(WelfareRequests.at))
      : Promise.resolve([]),
  ]);
  const view = await Promise.all(
    enrolments.map(async ({ e, name }) => ({ id: e.id, employeeId: e.employeeId, employeeName: name, benefitId: e.benefitId, since: e.since, dependants: await openDependants(e.dependantsEnc) })),
  );
  return {
    catalogue: catalogue.map((b) => ({ id: b.id, name: b.name, provider: b.provider, description: b.description, employerCost: b.employerCost, employeeCost: b.employeeCost, dependants: b.dependants, eligible: b.eligible })),
    mine: view.filter((e) => e.employeeId === v.employeeId),
    // HR sees how many dependants each person has; names stay with the person and HR's records view.
    all: hr ? view : [],
    welfare: welfare.map(({ w, name }) => ({
      id: w.id,
      employeeId: w.employeeId,
      employeeName: name,
      kind: w.kind as WelfareKind,
      amount: money(w.amount),
      note: w.note,
      status: w.status as "PENDING" | "APPROVED" | "PAID" | "REJECTED",
      decidedBy: w.decidedBy,
      at: w.at.toISOString(),
      financeRef: w.financeRef,
      paidAt: w.paidAt?.toISOString() ?? null,
    })),
    canDecide: hasRole(v, HrRoles.MANAGER),
    canRecordPaid: isPayroll(v) || v.pay,
    names: Object.fromEntries(await namesOf(welfare.map((x) => x.w.decidedBy))),
  };
}

function cleanDependants(list: Dependant[]) {
  if (list.length > 10) throw new ApiError("Up to 10 dependants", 422);
  const today = todayIso();
  return list.map((d) => {
    const name = d.name.trim();
    if (name.length < 2) throw new ApiError("Add each dependant's full name", 422);
    if (!RELATIONS.includes(d.relation)) throw new ApiError("Relation: spouse, child, parent or other", 422);
    if (!DATE.test(d.dob) || d.dob > today) throw new ApiError(`Check ${name}'s date of birth`, 422);
    return { name, relation: d.relation, dob: d.dob };
  });
}

/** Join a benefit, or update your dependants on one you're in. */
export async function enrol(v: Viewer, benefitId: string, dependants: Dependant[], actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  const [b] = await dbClient.db.select().from(Benefits).where(and(eq(Benefits.id, benefitId), eq(Benefits.active, true)));
  if (!b) throw new ApiError("Benefit not found", 404);
  if (!b.dependants && dependants.length) throw new ApiError(`${b.name} doesn't cover dependants`, 422);
  const clean = cleanDependants(dependants);
  const enc = await sealDependants(clean);
  const [row] = await dbClient.db
    .insert(BenefitEnrolments)
    .values({ employeeId: v.employeeId, benefitId, since: todayIso(), dependantsEnc: enc })
    .onConflictDoUpdate({ target: [BenefitEnrolments.employeeId, BenefitEnrolments.benefitId], set: { dependantsEnc: enc } })
    .returning({ id: BenefitEnrolments.id });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "benefit.enrolled", resource: { type: "hr_benefit_enrolment", id: row.id }, metadata: { benefit: b.name, dependants: clean.length }, request });
  return { id: row.id };
}

export async function requestWelfare(v: Viewer, kind: WelfareKind, note: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  if (!(kind in WELFARE_POLICY)) throw new ApiError("Choose what the support is for", 422);
  if (note.trim().length < 5) throw new ApiError("Add a short note (who, and when)", 422);
  const [open] = await dbClient.db
    .select({ id: WelfareRequests.id })
    .from(WelfareRequests)
    .where(and(eq(WelfareRequests.employeeId, v.employeeId), eq(WelfareRequests.kind, kind), eq(WelfareRequests.status, "PENDING")));
  if (open) throw new ApiError(`You already have a ${WELFARE_LABEL[kind].toLowerCase()} request waiting`, 409);
  const [w] = await dbClient.db
    .insert(WelfareRequests)
    .values({ employeeId: v.employeeId, kind, amount: WELFARE_POLICY[kind], note: note.trim().slice(0, 500) })
    .returning({ id: WelfareRequests.id });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "welfare.requested", resource: { type: "hr_welfare", id: w.id }, metadata: { kind, amount: WELFARE_POLICY[kind] }, request });
  return { id: w.id, amount: WELFARE_POLICY[kind] };
}

export async function decideWelfare(v: Viewer, id: string, approve: boolean, note: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager decides welfare support", 403, "FORBIDDEN");
  needPin(auth, "Enter your approval PIN to decide welfare support.");
  if (!approve && note.trim().length < 3) throw new ApiError("Say why", 422);
  await dbClient.db.transaction(async (tx) => {
    const [w] = await tx.select().from(WelfareRequests).where(eq(WelfareRequests.id, id)).for("update");
    if (!w || w.status !== "PENDING") throw new ApiError("Not waiting", 409);
    if (w.employeeId === v.employeeId) throw new ApiError("Someone else decides your own request", 403, "SOD_SELF");
    await tx.update(WelfareRequests).set({ status: approve ? "APPROVED" : "REJECTED", decidedBy: v.constituentId }).where(eq(WelfareRequests.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: approve ? "welfare.approved" : "welfare.declined", resource: { type: "hr_welfare", id }, metadata: { kind: w.kind, amount: money(w.amount) }, reason: note.trim() || undefined, request });
  });
}

/** The payroll team records YPF Finance's payment reference once Finance has paid. */
export async function recordWelfarePaid(v: Viewer, id: string, reference: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!isPayroll(v) && !v.pay) throw new ApiError("The payroll team records welfare payments", 403, "FORBIDDEN");
  const ref = reference.trim();
  if (ref.length < 3) throw new ApiError("Enter YPF Finance's payment reference", 422);
  await dbClient.db.transaction(async (tx) => {
    const [w] = await tx.select().from(WelfareRequests).where(eq(WelfareRequests.id, id)).for("update");
    if (!w || w.status !== "APPROVED") throw new ApiError("Only approved requests are paid", 409);
    if (w.employeeId === v.employeeId) throw new ApiError("Someone else records a payment to you", 403, "SOD_SELF");
    await tx.update(WelfareRequests).set({ status: "PAID", financeRef: ref, paidBy: v.constituentId, paidAt: new Date() }).where(eq(WelfareRequests.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "welfare.paid", resource: { type: "hr_welfare", id }, metadata: { reference: ref, amount: money(w.amount) }, request });
  });
}

/** Approved welfare not yet paid, and welfare waiting for the HR Manager (for tasks and notifications). */
export async function welfareWaiting() {
  return dbClient.db
    .select({ w: WelfareRequests, name: Employees.name, login: Employees.constituentId })
    .from(WelfareRequests)
    .innerJoin(Employees, eq(Employees.id, WelfareRequests.employeeId))
    .where(inArray(WelfareRequests.status, ["PENDING", "APPROVED"]));
}

export const welfareLabel = (k: string) => WELFARE_LABEL[k as WelfareKind] ?? k;
