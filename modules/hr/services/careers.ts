/**
 * The public side of recruitment (no sign-in): the careers page, applying,
 * checking where an application is, job alerts, and reading and signing an
 * offer through its private link. Candidates never see scores, notes,
 * interview kits or knock-out answers.
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getPeopleUrl } from "@/shared/utils/appUrls";
import { recordAuditEvent, systemActor } from "@/modules/core/public";
import { JobApplications, Departments, JobAlerts, Jobs, Offers, Requisitions } from "../db/schema";
import { todayIso } from "../domain/ghanaLeave";
import { APPLICATION_STEP, EMAIL, screen, type Stage } from "../domain/hiring";
import { jobView, mail, offerView, tokenIndex } from "./hiring";
import { automationEnabled } from "./automations";
import { convertOffer } from "./joiners";

const PUBLIC = systemActor("hr.careers");

async function publicJobs(id?: string) {
  const rows = await dbClient.db
    .select({ job: Jobs, department: Departments.name })
    .from(Jobs)
    .innerJoin(Requisitions, eq(Requisitions.id, Jobs.requisitionId))
    .innerJoin(Departments, eq(Departments.id, Requisitions.departmentId))
    .where(and(eq(Jobs.status, "OPEN"), gte(Jobs.closeAt, todayIso()), id ? eq(Jobs.id, id) : eq(Jobs.internal, false)))
    .orderBy(desc(Jobs.openAt));
  return rows.map(({ job, department }) => {
    const v = jobView(job, department);
    return { ...v, kit: undefined, questions: v.questions.map((q) => ({ id: q.id, text: q.text, kind: q.kind })) };
  });
}

export async function careers() {
  return publicJobs();
}

/** One open job. An internal job opens by its direct link (shared with staff), but isn't listed. */
export async function career(id: string) {
  return (await publicJobs(id))[0] ?? null;
}

export type ApplyInput = {
  name: string;
  email: string;
  phone: string;
  location: string;
  headline: string;
  experienceYears: number;
  education: string;
  cvText: string;
  why: string;
  consent: boolean;
  extra?: Record<string, string>;
};

export async function apply(jobId: string, input: ApplyInput) {
  const [job] = await dbClient.db.select().from(Jobs).where(eq(Jobs.id, jobId));
  if (!job || job.status !== "OPEN" || job.closeAt < todayIso()) throw new ApiError("This job is no longer open", 409);
  if (!input.consent) throw new ApiError("Please agree to how we use your information", 422);
  const email = input.email.trim().toLowerCase();
  if (input.name.trim().length < 3 || !EMAIL.test(email)) throw new ApiError("Check your name and email", 422);
  if (input.cvText.trim().length < 30) throw new ApiError("Tell us about your experience (paste your CV)", 422);
  const ai = screen(job.criteria, { headline: input.headline, education: input.education, cvText: input.cvText });
  const extra = input.extra ?? {};
  const flags = job.questions.filter((q) => q.knockout && (extra[q.id] ?? "").toUpperCase() !== q.knockout).map((q) => `Answered "${extra[q.id] || "no answer"}" to: ${q.text}`);
  await dbClient.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('hr.apply'), hashtext(${jobId}))`);
    const [dup] = await tx.select({ id: JobApplications.id }).from(JobApplications).where(and(eq(JobApplications.jobId, jobId), eq(JobApplications.email, email)));
    if (dup) throw new ApiError("You've already applied for this job", 409);
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(JobApplications).where(eq(JobApplications.jobId, jobId));
    const alias = `Candidate ${n < 26 ? String.fromCharCode(65 + n) : n + 1}`;
    const [a] = await tx
      .insert(JobApplications)
      .values({
        jobId,
        email,
        alias,
        candidate: { name: input.name.trim(), email, phone: input.phone.trim(), location: input.location.trim(), headline: input.headline.trim(), experienceYears: input.experienceYears, education: input.education.trim() },
        cv: input.cvText.trim(),
        answers: [{ q: "Why do you want to work at YPF?", a: input.why.trim() }, ...job.questions.map((q) => ({ q: q.text, a: extra[q.id] ?? "" }))],
        flags,
        ai,
        events: [{ at: new Date().toISOString(), by: "Candidate", text: "Applied on the careers page" }],
      })
      .returning({ id: JobApplications.id });
    await recordAuditEvent(tx, { actor: PUBLIC, module: "hr", action: "application.received", resource: { type: "hr_application", id: a.id }, after: { jobId, alias } });
  });
  mail(email, `We've received your application: ${job.title}`, [
    `Dear ${input.name.trim().split(" ")[0]},`,
    `Thank you for applying for ${job.title} at YPF Africa. A person on our team reads every application.`,
    `You can check where it is at any time: ${getPeopleUrl()}/careers/status`,
    "The YPF Africa People team",
  ]);
}

/** Stage names only; never scores or notes. */
export async function applicationStatus(email: string) {
  const e = email.trim().toLowerCase();
  if (!EMAIL.test(e)) throw new ApiError("Enter the email you applied with", 422);
  const rows = await dbClient.db
    .select({ title: Jobs.title, appliedAt: JobApplications.appliedAt, stage: JobApplications.stage })
    .from(JobApplications)
    .innerJoin(Jobs, eq(Jobs.id, JobApplications.jobId))
    .where(eq(JobApplications.email, e))
    .orderBy(desc(JobApplications.appliedAt));
  return rows.map((r) => {
    const [step, label] = APPLICATION_STEP[r.stage as Stage];
    return { jobTitle: r.title, appliedAt: r.appliedAt.toISOString(), step, label, closed: r.stage === "REJECTED" };
  });
}

export async function jobAlert(email: string, interests: string[]) {
  const e = email.trim().toLowerCase();
  if (!EMAIL.test(e)) throw new ApiError("Check your email address", 422);
  const clean = [...new Set(interests.map((i) => i.trim()).filter(Boolean))].slice(0, 20);
  await dbClient.db.insert(JobAlerts).values({ email: e, interests: clean }).onConflictDoUpdate({ target: JobAlerts.email, set: { interests: clean, createdAt: new Date() } });
}

async function offerFor(token: string) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const [row] = await dbClient.db
    .select({ offer: Offers, candidate: JobApplications.candidate, title: Jobs.title })
    .from(Offers)
    .innerJoin(JobApplications, eq(JobApplications.id, Offers.applicationId))
    .innerJoin(Jobs, eq(Jobs.id, JobApplications.jobId))
    .where(eq(Offers.tokenBidx, tokenIndex(token)));
  return row ?? null;
}

export async function offerByToken(token: string) {
  const row = await offerFor(token);
  if (!row || !["SENT", "SIGNED", "DECLINED"].includes(row.offer.status)) return null;
  return offerView(row.offer, { candidateName: row.candidate.name, jobTitle: row.title, withToken: true, forCandidate: true });
}

export async function respondToOffer(token: string, accept: boolean, signatureName: string) {
  const row = await offerFor(token);
  if (!row || row.offer.status !== "SENT") throw new ApiError("This offer link isn't active", 409);
  const name = row.candidate.name;
  if (accept && signatureName.trim().replace(/\s+/g, " ").toLowerCase() !== name.trim().replace(/\s+/g, " ").toLowerCase()) throw new ApiError("Type your full name exactly as it appears in the letter to sign", 422);
  await dbClient.db.transaction(async (tx) => {
    const [o] = await tx.select().from(Offers).where(eq(Offers.id, row.offer.id)).for("update");
    if (o.status !== "SENT") throw new ApiError("This offer link isn't active", 409);
    await tx
      .update(Offers)
      .set({ status: accept ? "SIGNED" : "DECLINED", signedAt: accept ? new Date() : null, signatureName: accept ? signatureName.trim() : null })
      .where(eq(Offers.id, o.id));
    const [a] = await tx.select({ events: JobApplications.events }).from(JobApplications).where(eq(JobApplications.id, o.applicationId));
    await tx.update(JobApplications).set({ events: [{ at: new Date().toISOString(), by: name, text: accept ? "Signed the offer" : "Declined the offer" }, ...a.events] }).where(eq(JobApplications.id, o.applicationId));
    await recordAuditEvent(tx, { actor: PUBLIC, module: "hr", action: accept ? "offer.signed" : "offer.declined", resource: { type: "hr_offer", id: o.id } });
    // Automation "Add signed candidates as employees": the staff record and onboarding plan straight away.
    // While HR has it switched off, HR adds the starter from the candidate page instead.
    if (accept && (await automationEnabled("offer-to-employee"))) await convertOffer(tx, o.id, PUBLIC);
  });
}
