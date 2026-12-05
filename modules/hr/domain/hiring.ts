/**
 * Hiring rules and templates for YPF People: the job description draft,
 * interview kit, evidence-based CV screening (advice only, it never rejects),
 * the offer letter, and the onboarding and offboarding checklists. Ported
 * from ypf-people's demo so the server, not the browser, decides.
 */
import type { AiEvaluation, ChecklistTask, Criterion, KitSection } from "../db/schema";
import { addDays } from "./ghanaLeave";

export const STAGES = ["APPLIED", "SCREEN", "INTERVIEW", "REFERENCE", "OFFER", "HIRED", "REJECTED"] as const;
export type Stage = (typeof STAGES)[number];

/** Approval steps and the People role that decides each. */
export const REQUISITION_STEPS = [
  { name: "HR Manager", role: "hr.manager" },
  { name: "Finance Director (budget)", role: "hr.payroll_approver" },
  { name: "Executive Director", role: "hr.executive" },
];
export const offerSteps = (inBand: boolean) => [
  { name: "HR Manager", role: "hr.manager" },
  ...(inBand ? [] : [{ name: "Finance Director (out of band)", role: "hr.payroll_approver" }]),
  { name: "Executive Director", role: "hr.executive" },
];

export const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const contractWords = (t: string) => (t === "FIXED" ? "fixed-term" : t.toLowerCase());

export function draftJob(r: { title: string; departmentName: string; justification: string; contractType: string; startDate: string; gradeCode: string }) {
  return {
    summary: `Join YPF Africa as ${/^[aeiou]/i.test(r.title) ? "an" : "a"} ${r.title} in our ${r.departmentName} team.`,
    description: `YPF Africa is a youth-led platform that mobilises and equips young Africans to drive community transformation through advocacy, mentorship and action. As ${r.title}, you will support the ${r.departmentName} team in delivering this work: ${r.justification}\n\nWhat you'll do\n- Own the day-to-day work of the role and keep clear records\n- Work closely with colleagues and partners\n- Report progress to your manager every week\n\nWhat we offer\n- A ${contractWords(r.contractType)} contract starting ${r.startDate}\n- Salary within the ${r.gradeCode} band, SSNIT, 20 days' annual leave\n- A team that cares about young people`,
    criteria: [
      { text: `Qualification relevant to ${r.title.toLowerCase()} work`, type: "MUST" as const },
      { text: "Relevant work experience", type: "MUST" as const },
      { text: "Comfortable with Excel and online tools", type: "MUST" as const },
      { text: "Experience in a youth or non-profit organisation", type: "NICE" as const },
    ],
    inclusiveNotes: [
      'Avoided gendered words such as "he" or "chairman".',
      "Kept must-haves to what the job truly needs, so more qualified people apply.",
      "Mentioned flexibility for people with caring responsibilities.",
    ],
  };
}

export function interviewKit(criteria: Criterion[]): KitSection[] {
  return [
    ...criteria
      .filter((c) => c.type === "MUST")
      .slice(0, 3)
      .map((c) => ({
        competency: c.text,
        questions: [`Tell us about a time you used this in your work: ${c.text.toLowerCase()}. What did you do, and what was the result?`, "What would you do in your first month here to show this?"],
        goodAnswer: "A specific example (situation, what they did, the result), in their own words; honest about what they'd learn.",
      })),
    {
      competency: "Working with young people",
      questions: ["Describe a time you helped a young person or group make a change they cared about.", "How do you keep young people safe at an event you run?"],
      goodAnswer: "Puts young people's voice first; knows basic safeguarding: two adults present, report concerns, consent for photos.",
    },
    { competency: "Integrity and values", questions: ["Tell us about a time you were asked to cut a corner. What did you do?"], goodAnswer: "Recognises the risk, speaks up, follows the right process even under pressure." },
  ];
}

/** Looks for each criterion's key words in the CV and quotes the sentence. Advice for a person; never rejects. */
export function screen(criteria: Criterion[], input: { headline: string; education: string; cvText: string }): AiEvaluation {
  const text = `${input.headline} ${input.education} ${input.cvText}`.toLowerCase();
  const found = criteria.map((c) => {
    const words = c.text.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 4);
    const hit = words.find((w) => text.includes(w));
    const sentence = hit ? input.cvText.split(/[.\n]/).find((x) => x.toLowerCase().includes(hit))?.trim() : undefined;
    return { id: c.id, verdict: (hit ? (sentence ? "MET" : "PARTLY") : "NOT_SHOWN") as "MET" | "PARTLY" | "NOT_SHOWN", evidence: sentence ? `"${sentence.slice(0, 140)}"` : null };
  });
  const weight = (i: number) => (criteria[i].type === "MUST" ? 2 : 1);
  const total = criteria.reduce((s, _c, i) => s + weight(i), 0);
  const got = found.reduce((s, c, i) => s + (c.verdict === "MET" ? 1 : c.verdict === "PARTLY" ? 0.5 : 0) * weight(i), 0);
  return {
    score: total ? Math.round((got / total) * 100) : 0,
    criteria: found,
    summary: `${found.filter((c) => c.verdict === "MET").length} of ${found.length} criteria shown in the CV. A person reviews every application.`,
    version: "hr.match v1",
  };
}

export const APPLICATION_STEP: Record<Stage, [number, string]> = {
  APPLIED: [1, "Received: a person is reading it"],
  SCREEN: [2, "Being reviewed"],
  INTERVIEW: [3, "Interviews"],
  REFERENCE: [3, "References"],
  OFFER: [4, "Offer"],
  HIRED: [4, "Welcome to YPF"],
  REJECTED: [4, "Closed: thank you for applying"],
};

export const DEFAULT_CHECKS = () => [
  { item: "Ghana Card checked against the NIA", done: false, by: null },
  { item: "Certificates checked with the school", done: false, by: null },
  { item: "Police report (roles working with children)", done: false, by: null },
];

export function offerLetter(o: { candidateName: string; jobTitle: string; contractType: string; startDate: string; basic: string; hasAllowances: boolean; probationMonths: number; signer: string }) {
  const first = o.candidateName.split(" ")[0];
  const pay = Number(o.basic).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `Dear ${first},\n\nWe are delighted to offer you the position of ${o.jobTitle} at YPF Africa, on a ${contractWords(o.contractType)} contract starting ${o.startDate}.\n\nYour basic salary will be GHS ${pay} a month, paid monthly through payroll after statutory deductions (PAYE and SSNIT)${o.hasAllowances ? ", with the allowances in the schedule" : ""}.\n\nThe first ${o.probationMonths} months are a probation period. Your duties, hours and leave are set out in the attached contract and the YPF staff handbook.\n\nPlease confirm your acceptance by signing below.\n\nYours sincerely,\n${o.signer}\nHR Manager, YPF Africa`;
}

const task = (prefix: string, n: number, title: string, owner: ChecklistTask["owner"], due: string): ChecklistTask => ({ id: `${prefix}${n}`, title, owner, due, done: false, doneBy: null, doneAt: null });

export function onboardingTasks(startDate: string, probationMonths: number): ChecklistTask[] {
  const t = (n: number, title: string, owner: ChecklistTask["owner"], due: string) => task("t", n, title, owner, due);
  return [
    t(1, "Send welcome email and first-day plan", "HR", addDays(startDate, -5)),
    t(2, "Collect Ghana Card, SSNIT number and TIN", "HR", addDays(startDate, -2)),
    t(3, "New hire enters bank or MoMo details (verified by HR)", "EMPLOYEE", addDays(startDate, -1)),
    t(4, "Create YPF login (shared across the YPF suite)", "IT", addDays(startDate, -1)),
    t(5, "Laptop from YPF Finance's asset register", "IT", addDays(startDate, -1)),
    t(6, "Sign mandatory policies", "EMPLOYEE", startDate),
    t(7, "First-week plan and introductions", "MANAGER", startDate),
    t(8, "Add to payroll from start date (pro-rated)", "HR", startDate),
    t(9, "30-day check-in", "MANAGER", addDays(startDate, 30)),
    t(10, "Confirm or extend probation", "HR", addDays(startDate, probationMonths * 30)),
  ];
}

export function offboardingTasks(noticeDate: string, lastDay: string): ChecklistTask[] {
  const t = (n: number, title: string, owner: ChecklistTask["owner"], due: string) => task("x", n, title, owner, due);
  return [
    t(1, "Notice received and acknowledged", "HR", noticeDate),
    t(2, "Return laptop, phone, keys and ID card", "MANAGER", lastDay),
    t(3, "Finance clearance: advances, claims, petty cash", "FINANCE", addDays(lastDay, -2)),
    t(4, "Handover notes", "EMPLOYEE", addDays(lastDay, -1)),
    t(5, "Exit interview", "HR", addDays(lastDay, -1)),
    t(6, "Remove access on the last day", "IT", lastDay),
    t(7, "Final pay", "HR", lastDay),
    t(8, "Certificate of service", "HR", addDays(lastDay, 2)),
  ];
}
