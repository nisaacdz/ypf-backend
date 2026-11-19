/**
 * Journal validation (pure). The database re-checks the critical rules
 * (balance, postable accounts, open period) at posting time; this gives
 * people clear, line-by-line errors before they get that far.
 */
import { isMoney, isPositive, sum, toUnits } from "./money";

export const DIMENSIONS = ["fund", "project", "event", "chapter", "committee", "department", "grant"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export interface JournalLineInput {
  accountId: string;
  debit?: string;
  credit?: string;
  description?: string;
  fundId?: string | null;
  projectId?: string | null;
  eventId?: string | null;
  chapterId?: string | null;
  committeeId?: string | null;
  departmentId?: string | null;
  grantId?: string | null;
  /** Extra tags, e.g. { pettyCashFund: <id> } so a float's balance comes from the ledger. */
  dims?: Record<string, string> | null;
}

export interface AccountForValidation {
  id: string;
  code: string;
  name: string;
  postable: boolean;
  active: boolean;
  isControl: boolean;
  requiredDims: string[];
}

export interface JournalProblem {
  line: number | null; // 1-based, null for whole-entry problems
  message: string;
}

const DIM_FIELD: Record<Dimension, keyof JournalLineInput> = {
  fund: "fundId",
  project: "projectId",
  event: "eventId",
  chapter: "chapterId",
  committee: "committeeId",
  department: "departmentId",
  grant: "grantId",
};

export function validateJournalLines(
  lines: JournalLineInput[],
  accounts: Map<string, AccountForValidation>,
  options: { allowControlAccounts?: boolean } = {},
): { problems: JournalProblem[]; totalDebit: string; totalCredit: string } {
  const problems: JournalProblem[] = [];
  if (lines.length < 2) problems.push({ line: null, message: "A journal needs at least two lines." });
  if (lines.length > 500) problems.push({ line: null, message: "A journal can have at most 500 lines." });

  const debits: string[] = [];
  const credits: string[] = [];

  lines.forEach((l, i) => {
    const n = i + 1;
    const debit = l.debit ?? "0";
    const credit = l.credit ?? "0";
    if (!isMoney(debit) || !isMoney(credit)) {
      problems.push({ line: n, message: "Amounts must be decimals with at most 4 places, e.g. 1250.00." });
      return;
    }
    if (toUnits(debit) < 0n || toUnits(credit) < 0n) {
      problems.push({ line: n, message: "Amounts can't be negative; use the other side instead." });
      return;
    }
    const d = isPositive(debit);
    const c = isPositive(credit);
    if (d === c) problems.push({ line: n, message: "Each line needs either a debit or a credit (not both, not neither)." });
    debits.push(debit);
    credits.push(credit);

    const account = accounts.get(l.accountId);
    if (!account) {
      problems.push({ line: n, message: "Unknown account." });
      return;
    }
    if (!account.postable) problems.push({ line: n, message: `${account.code} ${account.name} is a heading; post to one of its sub-accounts.` });
    if (!account.active) problems.push({ line: n, message: `${account.code} ${account.name} is inactive.` });
    if (account.isControl && !options.allowControlAccounts) {
      problems.push({ line: n, message: `${account.code} ${account.name} is a control account fed by its sub-ledger; it can't take manual entries.` });
    }
    for (const dim of account.requiredDims) {
      const field = DIM_FIELD[dim as Dimension];
      if (field && !l[field]) problems.push({ line: n, message: `${account.code} ${account.name} needs a ${dim}.` });
    }
  });

  const totalDebit = debits.length ? sum(debits) : "0.00";
  const totalCredit = credits.length ? sum(credits) : "0.00";
  if (problems.length === 0 && toUnits(totalDebit) !== toUnits(totalCredit)) {
    problems.push({ line: null, message: `Debits (${totalDebit}) and credits (${totalCredit}) must be equal.` });
  }
  if (problems.length === 0 && toUnits(totalDebit) === 0n) {
    problems.push({ line: null, message: "A journal can't total zero." });
  }
  return { problems, totalDebit, totalCredit };
}

/** Swaps every line's side: the lines of a reversing entry. */
export function reverseLines<T extends { debit: string; credit: string }>(lines: T[]): T[] {
  return lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
}
