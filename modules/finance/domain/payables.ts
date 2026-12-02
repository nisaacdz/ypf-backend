/**
 * Payables rules (pure): withholding tax, account-name matching for payment
 * details, and supplier-invoice duplicate heuristics.
 */
import { fromUnits, toUnits } from "./money";

/**
 * Withholding tax on a gross amount: amount × rate%, rounded half-up to 2 dp.
 * Ghana deducts WHT from the payment to the supplier and pays it to GRA.
 */
export function withholdingTax(gross: string, ratePercent: string): string {
  // gross and rate are scale-4 integers; gross × rate / 100 in cents = g·r / 10^8.
  const product = toUnits(gross) * toUnits(ratePercent);
  const divisor = 100_000_000n;
  const cents = product / divisor + ((product % divisor) * 2n >= divisor ? 1n : 0n); // single half-up rounding
  return fromUnits(cents * 100n);
}

const STOP = new Set(["ltd", "limited", "company", "co", "enterprise", "enterprises", "ventures", "gh", "ghana", "the", "and", "&", "plc", "llc", "inc"]);

export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/** 0–1 similarity between the name we hold and the name the bank returns. */
export function nameMatchScore(expected: string, resolved: string): number {
  const a = new Set(nameTokens(expected));
  const b = new Set(nameTokens(resolved));
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const t of a) if (b.has(t)) common++;
  // Overlap relative to the shorter name: "Kofi Prints" vs "KOFI PRINTS AND SIGNS LTD" scores 1.
  return Math.round((common / Math.min(a.size, b.size)) * 1000) / 1000;
}

export const NAME_MATCH_THRESHOLD = 0.6;

export function last4(n: string): string {
  const digits = n.replace(/\D/g, "");
  return digits.slice(-4).padStart(4, "*");
}

export function normaliseAccountNumber(n: string): string {
  return n.replace(/[\s-]+/g, "");
}
