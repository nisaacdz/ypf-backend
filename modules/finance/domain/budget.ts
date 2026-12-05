/**
 * Budget line structure and matching (pure).
 *
 * A budget line is an annual amount for one account, optionally split by
 * dimensions (fund, project, event, chapter, committee, department). For
 * each account, every line must split by the *same* set of dimensions, e.g.
 * all "5100 Project costs" lines are per fund + project. Then a spend line
 * matches at most one budget line, and actuals are never counted twice.
 */
import { fromUnits, isMoney, toUnits } from "./money";

export const BUDGET_DIMS = ["fundId", "projectId", "eventId", "chapterId", "committeeId", "departmentId"] as const;
export type BudgetDim = (typeof BUDGET_DIMS)[number];
export type DimValues = Partial<Record<BudgetDim, string | null>>;

export interface BudgetLineInput extends DimValues {
  accountId: string;
  amount: string;
  note?: string;
  /** Planned spending per month, Jan–Dec; must add up to amount. Null = spread evenly. */
  phasing?: string[] | null;
}

export function splitOf(line: DimValues): BudgetDim[] {
  return BUDGET_DIMS.filter((d) => line[d] !== null && line[d] !== undefined && line[d] !== "");
}

export function lineKey(line: DimValues & { accountId: string }): string {
  return [line.accountId, ...BUDGET_DIMS.map((d) => line[d] ?? "-")].join("|");
}

export interface BudgetProblem {
  line: number;
  message: string;
}

export function validateBudgetLines(lines: BudgetLineInput[]): BudgetProblem[] {
  const problems: BudgetProblem[] = [];
  const splitByAccount = new Map<string, string>();
  const seen = new Set<string>();
  lines.forEach((l, i) => {
    const n = i + 1;
    if (!isMoney(l.amount) || toUnits(l.amount) < 0n) {
      problems.push({ line: n, message: "Budget amounts must be zero or more, e.g. 12000.00." });
    }
    if (l.phasing) {
      if (l.phasing.length !== 12 || l.phasing.some((m) => !isMoney(m) || toUnits(m) < 0n)) {
        problems.push({ line: n, message: "Monthly amounts need one figure (zero or more) for each of the 12 months." });
      } else if (isMoney(l.amount) && l.phasing.reduce((t, m) => t + toUnits(m), 0n) !== toUnits(l.amount)) {
        problems.push({ line: n, message: `The monthly amounts add up to ${fromUnits(l.phasing.reduce((t, m) => t + toUnits(m), 0n))}, not ${fromUnits(toUnits(l.amount))}.` });
      }
    }
    const split = splitOf(l).join(",");
    const first = splitByAccount.get(l.accountId);
    if (first === undefined) splitByAccount.set(l.accountId, split);
    else if (first !== split) {
      problems.push({
        line: n,
        message: `Every line for this account must split by the same dimensions (${first || "none"}); this one uses ${split || "none"}.`,
      });
    }
    const key = lineKey(l);
    if (seen.has(key)) problems.push({ line: n, message: "Duplicate budget line (same account and dimensions)." });
    seen.add(key);
  });
  return problems;
}

export interface MatchableLine extends DimValues {
  id: string;
  accountId: string;
}

/**
 * The budget line that governs spending on `accountId` with these dimensions:
 * same account, and equal values on every dimension the account's lines split by.
 * Returns `undefined` when the account isn't budgeted at all, `null` when it is
 * budgeted but not for this combination (e.g. a project with no line).
 */
export function matchBudgetLine<T extends MatchableLine>(lines: T[], accountId: string, dims: DimValues): T | null | undefined {
  const forAccount = lines.filter((l) => l.accountId === accountId);
  if (forAccount.length === 0) return undefined;
  return forAccount.find((l) => splitOf(l).every((d) => (dims[d] ?? null) === (l[d] ?? null))) ?? null;
}

/** qty (≤ 2 dp) × unit cost (≤ 2 dp) → exact amount. */
export function lineAmount(quantity: string, unitCost: string): string {
  const product = (toUnits(quantity) * toUnits(unitCost)) / 10000n; // scale 4, exact for ≤ 2 dp inputs
  const int = product / 10000n;
  const frac = (product % 10000n).toString().padStart(4, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${int}.${frac}`;
}
