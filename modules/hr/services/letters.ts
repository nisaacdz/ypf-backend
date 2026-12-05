/**
 * HR letters: staff ask (or HR starts one), HR drafts it from the record,
 * edits and issues it with a number (HR-GH-2026-001).
 *
 *  · A salary letter states pay, so only someone who sees pay drafts it, and
 *    only the HR Manager issues it, with the approval PIN.
 *  · Bodies are stored encrypted; others in HR see a salary letter's status,
 *    not its text.
 */
import { and, desc, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor, nextDocumentNumber, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type SessionAuthState, type Tx } from "@/modules/core/public";
import { Employees, HrLetters } from "../db/schema";
import { getSettings, needManage, needPin, needStaff, type Viewer } from "./records";

const CTX = "hr.letters.body";
const PAY_CTX = "hr.employees.pay";
export const LETTER_TYPES = ["EMPLOYMENT", "SALARY", "INTRODUCTION", "SERVICE", "PROBATION", "COMPLETION"] as const;
export type LetterType = (typeof LETTER_TYPES)[number];
type LetterRow = typeof HrLetters.$inferSelect;
type EmployeeRow = typeof Employees.$inferSelect;

const longDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The letter as drafted from the record. HR edits it before issuing. */
export async function letterBody(e: EmployeeRow, type: LetterType, purpose: string): Promise<string> {
  const org = (await getSettings()).organisation;
  const first = e.name.split(" ")[0];
  const since = longDate(e.hireDate);
  const kind =
    e.contractType === "PERMANENT" ? "a permanent contract"
    : e.contractType === "FIXED" ? `a fixed-term contract${e.contractEnd ? ` ending ${longDate(e.contractEnd)}` : ""}`
    : e.contractType === "NSS" ? "national service"
    : e.contractType === "INTERN" ? "an internship"
    : "a consultancy";
  switch (type) {
    case "EMPLOYMENT":
      return `This is to confirm that ${e.name} has worked for ${org.legalName} as ${e.title} since ${since}, on ${kind}.\n\nThis letter is issued at ${first}'s request for: ${purpose}.\n\nPlease contact the People Office at ${org.email} if you need to confirm anything.`;
    case "SALARY": {
      const pay = e.payEnc ? (JSON.parse(await getFieldEncryptor().decrypt(e.payEnc, PAY_CTX)) as { basic: string; allowances: { amount: string }[] }) : { basic: "0.00", allowances: [] };
      const gross = [pay.basic, ...pay.allowances.map((a) => a.amount)].reduce((s, x) => s + Math.round(Number(x) * 100), 0) / 100;
      return `This is to confirm that ${e.name} is employed by ${org.legalName} as ${e.title} since ${since}, on ${kind}.\n\n${first}'s gross monthly salary is GHS ${gross.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, paid monthly through payroll after statutory deductions.\n\nThis letter is issued at their request for: ${purpose}. It does not commit ${org.name} to any guarantee.`;
    }
    case "INTRODUCTION":
      return `We are pleased to introduce ${e.name}, ${e.title} at ${org.name}, who is authorised to represent us for: ${purpose}.\n\nWe would be grateful for any help you can give. Please contact the People Office at ${org.email} with any questions.`;
    case "SERVICE":
      return `This is to certify that ${e.name} worked for ${org.legalName} as ${e.title} from ${since}${e.terminationDate ? ` to ${longDate(e.terminationDate)}` : ""}.\n\nDuring this time ${first} contributed to our mission of equipping young Africans to drive community transformation. We thank them for their service and wish them every success.`;
    case "PROBATION":
      return `We are pleased to confirm your appointment as ${e.title} with effect from the end of your probation.\n\nThank you for your work during your first months at ${org.name}. All other terms of your contract stay the same.`;
    case "COMPLETION":
      return `This is to certify that ${e.name} completed ${e.contractType === "NSS" ? "their national service" : "an internship"} with ${org.name} as ${e.title}, from ${since}${e.contractEnd ? ` to ${longDate(e.contractEnd)}` : ""}.\n\nThey showed commitment and a willingness to learn, and we wish them well in the next step of their career.`;
  }
}

const seal = (body: string) => getFieldEncryptor().encrypt(body, CTX);
const unseal = async (enc: string | null) => (enc ? getFieldEncryptor().decrypt(enc, CTX) : "");

/** Who may read this letter's text: the person, and HR (salary letters: only HR who see pay). */
const readable = (v: Viewer, l: LetterRow) => l.employeeId === v.employeeId || (v.manage && (l.type !== "SALARY" || v.pay));

async function views(v: Viewer, rows: LetterRow[]) {
  const staff = new Map((await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees)).map((e) => [e.id, e.name]));
  return Promise.all(
    rows.map(async (l) => ({
      id: l.id,
      number: l.number,
      employeeId: l.employeeId,
      employeeName: staff.get(l.employeeId) ?? "",
      type: l.type as LetterType,
      addressee: l.addressee,
      purpose: l.purpose,
      body: readable(v, l) ? await unseal(l.bodyEnc) : "",
      status: l.status as "REQUESTED" | "DRAFT" | "ISSUED" | "DECLINED",
      requestedBy: l.requestedBy,
      requestedAt: l.requestedAt.toISOString(),
      issuedBy: l.issuedBy,
      issuedAt: l.issuedAt?.toISOString() ?? null,
      note: l.note,
    })),
  );
}

/** Someone's letters, or (HR, no employee given) the whole queue. */
export async function listLetters(v: Viewer, employeeId?: string) {
  needStaff(v);
  if (!employeeId) {
    if (!v.manage && !v.viewAll) throw new ApiError("The letters queue is for HR", 403, "FORBIDDEN");
    return views(v, await dbClient.db.select().from(HrLetters).orderBy(desc(HrLetters.requestedAt)).limit(500));
  }
  if (employeeId !== v.employeeId && !v.manage && !v.viewAll) throw new ApiError("Only HR and the person can see their letters", 403, "FORBIDDEN");
  return views(v, await dbClient.db.select().from(HrLetters).where(eq(HrLetters.employeeId, employeeId)).orderBy(desc(HrLetters.requestedAt)));
}

export async function requestLetter(v: Viewer, input: { employeeId?: string; type: LetterType; addressee: string; purpose: string }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const target = input.employeeId ?? v.employeeId;
  if (!target) throw new ApiError("You don't have an employee record", 404);
  if (target !== v.employeeId) needManage(v);
  if (!LETTER_TYPES.includes(input.type)) throw new ApiError("Choose the kind of letter", 422);
  if (input.purpose.trim().length < 3) throw new ApiError("Say what it's for", 422);
  const [e] = await dbClient.db.select({ id: Employees.id }).from(Employees).where(eq(Employees.id, target));
  if (!e) throw new ApiError("Employee not found", 404);
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(HrLetters)
      .values({ employeeId: target, type: input.type, addressee: input.addressee.trim() || "To whom it may concern", purpose: input.purpose.trim(), requestedBy: v.constituentId })
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "letter.requested", resource: { type: "hr_letter", id: row.id }, metadata: { employeeId: target, type: row.type }, request });
    return (await views(v, [row]))[0];
  });
}

async function loadForHr(v: Viewer, id: string, db: DbOrTx = dbClient.db) {
  needManage(v);
  const [l] = await db.select().from(HrLetters).where(eq(HrLetters.id, id));
  if (!l) throw new ApiError("Letter not found", 404);
  if (l.type === "SALARY" && !v.pay) throw new ApiError("A salary letter is drafted and issued by the HR Manager", 403, "FORBIDDEN");
  return l;
}

/** Drafts the letter from their record. */
export async function draftLetter(v: Viewer, id: string) {
  const l = await loadForHr(v, id);
  if (l.status === "ISSUED" || l.status === "DECLINED") throw new ApiError("This letter is closed", 409);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, l.employeeId));
  const body = await letterBody(e, l.type as LetterType, l.purpose);
  const [row] = await dbClient.db.update(HrLetters).set({ bodyEnc: await seal(body), status: "DRAFT" }).where(eq(HrLetters.id, id)).returning();
  return (await views(v, [row]))[0];
}

/** Issues the letter with its number. Salary letters: the HR Manager, with the PIN. */
export async function issueLetter(v: Viewer, id: string, body: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  const l = await loadForHr(v, id);
  if (l.status === "ISSUED" || l.status === "DECLINED") throw new ApiError("This letter can't be issued", 409);
  if (body.trim().length < 40) throw new ApiError("Write the letter first", 422);
  if (l.employeeId === v.employeeId) throw new ApiError("Someone else in HR issues your own letters", 403, "SOD_SELF");
  if (l.type === "SALARY") {
    if (!v.approveJobChange) throw new ApiError("Only the HR Manager issues salary letters", 403, "FORBIDDEN");
    needPin(auth, "Enter your approval PIN to issue a salary letter.");
  }
  return dbClient.db.transaction(async (tx) => {
    const year = new Date().getUTCFullYear();
    const { number } = await nextDocumentNumber(tx, { docType: "HR", scope: "GH", period: String(year), width: 3 });
    const [row] = await tx
      .update(HrLetters)
      .set({ bodyEnc: await seal(body.trim()), status: "ISSUED", number, issuedBy: v.constituentId, issuedAt: new Date() })
      .where(and(eq(HrLetters.id, id), eq(HrLetters.status, l.status)))
      .returning();
    if (!row) throw new ApiError("Someone else just changed this letter", 409);
    await recordAuditEvent(tx, { actor, module: "hr", action: "letter.issued", resource: { type: "hr_letter", id }, metadata: { employeeId: l.employeeId, type: l.type, number }, request });
    return (await views(v, [row]))[0];
  });
}

export async function declineLetter(v: Viewer, id: string, note: string, actor: Actor, request?: RequestContext) {
  const l = await loadForHr(v, id);
  if (note.trim().length < 5) throw new ApiError("Say why", 422);
  if (l.status === "ISSUED" || l.status === "DECLINED") throw new ApiError("This letter is closed", 409);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(HrLetters).set({ status: "DECLINED", note: note.trim() }).where(eq(HrLetters.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "letter.declined", resource: { type: "hr_letter", id }, metadata: { employeeId: l.employeeId, type: l.type }, reason: note.trim(), request });
  });
}

/** A letter issued by the system on an HR decision (probation confirmed), inside that decision's transaction. */
export async function issueSystemLetter(tx: Tx, e: EmployeeRow, type: LetterType, purpose: string, issuedBy: string) {
  const { number } = await nextDocumentNumber(tx, { docType: "HR", scope: "GH", period: String(new Date().getUTCFullYear()), width: 3 });
  const [row] = await tx
    .insert(HrLetters)
    .values({ employeeId: e.id, type, addressee: e.name, purpose, bodyEnc: await seal(await letterBody(e, type, purpose)), status: "ISSUED", number, requestedBy: issuedBy, issuedBy, issuedAt: new Date() })
    .returning();
  return row;
}
