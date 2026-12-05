/**
 * The Ghana leave pack: leave types and entitlements (Labour Act 2003 and YPF
 * policy), public holidays, and working days. Ported from ypf-people's
 * lib/hr/ghana.ts so the server, not the browser, decides.
 */

export interface LeaveType {
  code: string;
  name: string;
  /** Working days a year (or per event). */
  entitlement: number;
  paid: boolean;
  needsDocument: boolean;
  carryOverMax: number;
  note: string;
}

export const LEAVE_TYPES: LeaveType[] = [
  { code: "ANNUAL", name: "Annual leave", entitlement: 20, paid: true, needsDocument: false, carryOverMax: 5, note: "Labour Act 2003 minimum is 15 working days; YPF policy gives 20. Up to 5 days carry over to March." },
  { code: "SICK", name: "Sick leave", entitlement: 10, paid: true, needsDocument: true, carryOverMax: 0, note: "A medical note is needed for 2 or more days in a row." },
  { code: "MATERNITY", name: "Maternity leave", entitlement: 84, paid: true, needsDocument: true, carryOverMax: 0, note: "12 weeks (Labour Act s.57), counted in calendar days by law; shown as working-day equivalent here." },
  { code: "PATERNITY", name: "Paternity leave", entitlement: 5, paid: true, needsDocument: false, carryOverMax: 0, note: "YPF policy." },
  { code: "COMPASSIONATE", name: "Compassionate leave", entitlement: 5, paid: true, needsDocument: false, carryOverMax: 0, note: "Bereavement of close family." },
  { code: "STUDY", name: "Study / exam leave", entitlement: 5, paid: true, needsDocument: true, carryOverMax: 0, note: "For exams related to the role." },
  { code: "UNPAID", name: "Unpaid leave", entitlement: 20, paid: false, needsDocument: false, carryOverMax: 0, note: "Reduces pay for the days taken." },
];
export const leaveType = (code: string) => LEAVE_TYPES.find((t) => t.code === code);

export interface Holiday {
  date: string;
  name: string;
}

/** Ghana public holidays (Public Holidays Act, as amended). Eid dates follow the official announcement each year. */
export const HOLIDAYS: Holiday[] = [
  { date: "2026-01-01", name: "New Year's Day" },
  { date: "2026-01-07", name: "Constitution Day" },
  { date: "2026-03-06", name: "Independence Day" },
  { date: "2026-03-20", name: "Eid al-Fitr (to be confirmed)" },
  { date: "2026-04-03", name: "Good Friday" },
  { date: "2026-04-06", name: "Easter Monday" },
  { date: "2026-05-01", name: "May Day" },
  { date: "2026-05-27", name: "Eid al-Adha (to be confirmed)" },
  { date: "2026-07-01", name: "Republic Day" },
  { date: "2026-08-04", name: "Founders' Day" },
  { date: "2026-09-21", name: "Kwame Nkrumah Memorial Day" },
  { date: "2026-12-04", name: "Farmers' Day" },
  { date: "2026-12-25", name: "Christmas Day" },
  { date: "2026-12-26", name: "Boxing Day" },
  { date: "2027-01-01", name: "New Year's Day" },
  { date: "2027-01-07", name: "Constitution Day" },
  { date: "2027-03-06", name: "Independence Day" },
  { date: "2027-03-10", name: "Eid al-Fitr (to be confirmed)" },
  { date: "2027-03-26", name: "Good Friday" },
  { date: "2027-03-29", name: "Easter Monday" },
  { date: "2027-05-01", name: "May Day" },
  { date: "2027-05-17", name: "Eid al-Adha (to be confirmed)" },
  { date: "2027-07-01", name: "Republic Day" },
  { date: "2027-08-04", name: "Founders' Day" },
  { date: "2027-09-21", name: "Kwame Nkrumah Memorial Day" },
  { date: "2027-12-03", name: "Farmers' Day" },
  { date: "2027-12-25", name: "Christmas Day" },
  { date: "2027-12-27", name: "Boxing Day (observed)" },
];
const HOLIDAY_SET = new Set(HOLIDAYS.map((h) => h.date));
export const holidayOn = (iso: string) => HOLIDAYS.find((h) => h.date === iso) ?? null;

const DAY = 86_400_000;
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (iso: string, n: number) => isoDay(new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY));
export const todayIso = () => isoDay(new Date());
export const mondayOf = (iso: string) => addDays(iso, -((new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7));
export const niceDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** Working days between two dates inclusive: Monday to Friday, not public holidays. */
export function workingDays(start: string, end: string): number {
  if (!start || !end || end < start) return 0;
  let n = 0;
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6 && !HOLIDAY_SET.has(d)) n += 1;
  }
  return n;
}
