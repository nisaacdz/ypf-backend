/**
 * Pure rules for People staff records, shared by the service and its tests.
 * Money is a decimal string ("1250.00"), compared without floats.
 */

export const ALLOWANCES: Record<string, { name: string; taxable: boolean }> = {
  TRANSPORT: { name: "Transport allowance", taxable: true },
  COMMS: { name: "Communication allowance", taxable: true },
  RESPONSIBILITY: { name: "Responsibility allowance", taxable: true },
  NSS: { name: "NSS allowance", taxable: false },
  STIPEND: { name: "Intern stipend", taxable: true },
  HOUSING: { name: "Housing allowance", taxable: true },
};

export const MONEY = /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/;

/** Money as integer pesewas, so sums and comparisons are exact. */
export const toPesewas = (m: string): bigint => {
  const [whole, frac = ""] = m.split(".");
  return BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2));
};
export const fromPesewas = (p: bigint): string => {
  const neg = p < 0n;
  const a = neg ? -p : p;
  return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
};
export const money = (m: string) => fromPesewas(toPesewas(m));
export const sumMoney = (...xs: string[]) => fromPesewas(xs.reduce((s, x) => s + toPesewas(x), 0n));
export const cmpMoney = (a: string, b: string) => {
  const d = toPesewas(a) - toPesewas(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
};

export const maskNumber = (n: string) => `••••${n.slice(-4)}`;

/** Salary account numbers: 10-digit MoMo starting with 0, or 10–16 digit bank account. */
export function checkAccountNumber(kind: "BANK" | "MOMO", raw: string): string {
  const n = raw.replace(/[\s-]/g, "");
  const okNumber = kind === "MOMO" ? /^0\d{9}$/.test(n) : /^\d{10,16}$/.test(n);
  if (!okNumber) {
    throw Object.assign(new Error(kind === "MOMO" ? "A mobile money number has 10 digits and starts with 0" : "A bank account number has 10 to 16 digits"), { status: 422 });
  }
  return n;
}

/** A funding or programme split: percentages that are whole numbers adding to 100. */
export function checkSplit(split: { projectId: string | null; pct: number }[]): string | null {
  if (!split.length) return "Add at least one line";
  if (split.some((x) => !Number.isInteger(x.pct) || x.pct <= 0 || x.pct > 100)) return "Each share is a whole percentage";
  if (split.reduce((s, x) => s + x.pct, 0) !== 100) return "The shares must add up to 100%";
  const ids = split.map((x) => x.projectId ?? "general");
  if (new Set(ids).size !== ids.length) return "Each programme appears once";
  return null;
}

export const DEFAULT_PEOPLE_SETTINGS = {
  organisation: {
    name: "YPF Ghana",
    legalName: "Youths Pioneering a Future Africa (Ghana)",
    address: "",
    email: "people@ypfafrica.org",
    tin: "",
    documentStyle: "classic",
    signatoryName: "",
    signatoryRole: "HR Manager, for YPF Africa",
    payslipPassword: true,
  },
  approvals: {
    leaveToHrOverDays: 10,
    offerOutOfBandFinance: true,
    jobChangeNeedsExecutiveOverPct: 15,
    timesheetReminderDay: "FRIDAY",
    requisitionExecutiveOverCost: "0.00",
  },
  security: { pinWindowSeconds: 90, bankCoolingHours: 48, sessionTimeoutMinutes: 30, recordPayViews: true, maskPayInLists: true },
  gtai: { enabled: true, staffPayslipQA: true, hrInsights: true, draftLetters: true, draftReviews: true, keepChatsDays: 30 },
} as const;

export type SettingsSection = keyof typeof DEFAULT_PEOPLE_SETTINGS | "attendance";
