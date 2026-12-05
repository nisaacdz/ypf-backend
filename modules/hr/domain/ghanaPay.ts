/**
 * The Ghana statutory pay pack: PAYE bands, SSNIT, welfare dues and the
 * monthly calculation for one person. Ported from ypf-people's
 * lib/hr/ghana.ts, in exact pesewas (no floating point).
 *
 * DRAFT PACK: a Ghana payroll professional checks these rates, and payroll
 * runs alongside the current spreadsheet for two months, before it pays real
 * money (see the People build plan, release 4).
 */
import { ALLOWANCES } from "./records";

export const PACK_VERSION = "GH-2026.1-draft";

/** Monthly PAYE bands (resident), on chargeable income. Draft: verify with GRA's current table. */
export const PAYE_BANDS: { upTo: number | null; rate: number }[] = [
  { upTo: 490, rate: 0 },
  { upTo: 600, rate: 5 },
  { upTo: 730, rate: 10 },
  { upTo: 3896.67, rate: 17.5 },
  { upTo: 19896.67, rate: 25 },
  { upTo: 50416.67, rate: 30 },
  { upTo: null, rate: 35 },
];
/** % of basic salary. Tier 1 is 13.5% of basic; the rest of the 18.5% is Tier 2. */
export const SSNIT = { employee: "5.5", employer: "13" };
export const WELFARE_DUES = "20.00";

export type PayLine = { code: string; name: string; kind: "EARNING" | "DEDUCTION" | "EMPLOYER"; amount: string; note?: string };
export interface PayCalc {
  lines: PayLine[];
  gross: string;
  deductions: string;
  net: string;
  paye: string;
  chargeable: string;
  ssnitEmployee: string;
  ssnitEmployer: string;
  employerCost: string;
}

// ─── Exact money ────────────────────────────────────────────────────────────

export const p = (m: string): bigint => {
  const neg = m.trim().startsWith("-");
  const [i, f = ""] = m.trim().replace(/^-/, "").split(".");
  const v = BigInt(i || "0") * 100n + BigInt((f + "00").slice(0, 2));
  return neg ? -v : v;
};
export const m = (v: bigint): string => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`;
};
/** Rounds num/den to the nearest whole (half away from zero), for non-negative values. */
export const div = (num: bigint, den: bigint) => (num * 2n + den) / (den * 2n);
const bp = (pct: string) => p(pct); // "5.5" → 550 basis points
const percentOf = (amount: bigint, pct: string) => div(amount * bp(pct), 10000n);

export function paye(chargeable: bigint): bigint {
  if (chargeable <= 0n) return 0n;
  let left = chargeable;
  let prev = 0n;
  let units = 0n; // pesewas × basis points
  for (const b of PAYE_BANDS) {
    const cap = b.upTo === null ? null : p(b.upTo.toFixed(2));
    const width = cap === null ? left : left < cap - prev ? left : cap - prev;
    if (width <= 0n) break;
    units += width * p(b.rate.toFixed(2));
    left -= width;
    if (cap !== null) prev = cap;
    if (left <= 0n) break;
  }
  return div(units, 10000n);
}

export type CalcInput = {
  basic: string;
  allowances: { code: string; amount: string }[];
  payGroup: "STAFF" | "INTERN_NSS";
  /** Working days paid / working days in the month (joiners and leavers). */
  prorate?: { num: number; den: number };
  unpaidDays?: number;
  extraEarnings?: { code: string; name: string; amount: string; taxable: boolean; note?: string }[];
  extraDeductions?: { code: string; name: string; amount: string }[];
};

/**
 * One person's month. Staff: SSNIT on basic, PAYE on (basic + taxable
 * allowances + taxable extras − employee SSNIT), welfare dues. Interns and
 * NSS: no SSNIT or welfare; the NSS allowance is exempt in this draft pack.
 */
export function calculatePay(input: CalcInput): PayCalc {
  const num = BigInt(input.prorate?.num ?? 1);
  const den = BigInt(input.prorate?.den || 1);
  const scale = (v: string) => (num >= den ? p(v) : div(p(v) * num, den));
  const lines: PayLine[] = [];
  let basic = scale(input.basic);
  const unpaid = input.unpaidDays ?? 0;
  if (unpaid > 0 && basic > 0n) {
    const cut = div(basic * BigInt(unpaid), 22n);
    const take = cut > basic ? basic : cut;
    basic -= take;
    lines.push({ code: "UNPAID", name: `Unpaid leave (${unpaid} day${unpaid === 1 ? "" : "s"})`, kind: "EARNING", amount: m(-take) });
  }
  if (basic > 0n) lines.unshift({ code: "BASIC", name: "Basic salary", kind: "EARNING", amount: m(basic), ...(num < den ? { note: `${Math.round((Number(num) / Number(den)) * 100)}% of the month` } : {}) });
  let taxable = 0n;
  let allowances = 0n;
  for (const a of input.allowances) {
    const amt = scale(a.amount);
    lines.push({ code: a.code, name: ALLOWANCES[a.code]?.name ?? a.code, kind: "EARNING", amount: m(amt) });
    allowances += amt;
    if (ALLOWANCES[a.code]?.taxable !== false) taxable += amt;
  }
  let extraEarn = 0n;
  for (const x of input.extraEarnings ?? []) {
    lines.push({ code: x.code, name: x.name, kind: "EARNING", amount: x.amount, ...(x.note ? { note: x.note } : {}) });
    extraEarn += p(x.amount);
    if (x.taxable) taxable += p(x.amount);
  }
  const gross = basic + allowances + extraEarn;
  const staff = input.payGroup === "STAFF";
  const ssnitEe = staff ? percentOf(basic, SSNIT.employee) : 0n;
  const ssnitEr = staff ? percentOf(basic, SSNIT.employer) : 0n;
  const chargeable = basic + taxable - ssnitEe;
  const tax = paye(chargeable > 0n ? chargeable : 0n);
  const welfare = staff ? p(WELFARE_DUES) : 0n;
  if (staff) lines.push({ code: "SSNIT_EE", name: "SSNIT (employee 5.5%)", kind: "DEDUCTION", amount: m(ssnitEe) });
  lines.push({ code: "PAYE", name: "Income tax (PAYE)", kind: "DEDUCTION", amount: m(tax), note: `On chargeable income ${m(chargeable > 0n ? chargeable : 0n)}` });
  if (staff) lines.push({ code: "WELFARE", name: "Staff welfare dues", kind: "DEDUCTION", amount: m(welfare) });
  let extra = 0n;
  for (const x of input.extraDeductions ?? []) {
    lines.push({ code: x.code, name: x.name, kind: "DEDUCTION", amount: x.amount });
    extra += p(x.amount);
  }
  if (staff) lines.push({ code: "SSNIT_ER", name: "SSNIT (employer 13%)", kind: "EMPLOYER", amount: m(ssnitEr) });
  const deductions = ssnitEe + tax + welfare + extra;
  return { lines, gross: m(gross), deductions: m(deductions), net: m(gross - deductions), paye: m(tax), chargeable: m(chargeable > 0n ? chargeable : 0n), ssnitEmployee: m(ssnitEe), ssnitEmployer: m(ssnitEr), employerCost: m(gross + ssnitEr) };
}

/** SSNIT Tier 1 (13.5% of basic) and Tier 2 (the rest of employee + employer). */
export function ssnitTiers(basic: string, employee: string, employer: string) {
  const tier1 = percentOf(p(basic), "13.5");
  return { tier1: m(tier1), tier2: m(p(employee) + p(employer) - tier1) };
}

export const PAY_ITEM_LABEL: Record<string, string> = {
  BONUS: "Bonus",
  OVERTIME: "Overtime",
  ARREARS: "Arrears / back pay",
  ONE_OFF_ALLOWANCE: "One-off allowance",
  DEDUCTION: "Deduction",
  LOAN_REPAYMENT: "Loan repayment",
  ADVANCE_RECOVERY: "Advance recovery",
  FINAL_PAY: "Final pay",
};
export const EARNING_ITEMS = ["BONUS", "OVERTIME", "ARREARS", "ONE_OFF_ALLOWANCE", "FINAL_PAY"];

export const monthLabel = (period: string) => new Date(`${period}-15T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
export function monthBounds(period: string) {
  const [y, mo] = period.split("-").map(Number);
  return { start: `${period}-01`, end: new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10) };
}
export function nextPeriod(period: string) {
  const [y, mo] = period.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
}
