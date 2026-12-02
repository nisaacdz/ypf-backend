/**
 * Exact money arithmetic on decimal strings (4 decimal places, the ledger's
 * numeric(19,4) scale). Values move through the system as strings and are
 * summed as BigInt units, never as JS floating-point numbers.
 */
export const SCALE = 4;
const FACTOR = 10n ** BigInt(SCALE);
const DECIMAL = /^-?(0|[1-9]\d{0,14})(\.\d{1,4})?$/;

export function isMoney(v: unknown): v is string {
  return typeof v === "string" && DECIMAL.test(v);
}

export function toUnits(v: string): bigint {
  if (!isMoney(v)) throw new Error(`Not a money amount: "${v}"`);
  const neg = v.startsWith("-");
  const [i, f = ""] = (neg ? v.slice(1) : v).split(".");
  const units = BigInt(i) * FACTOR + BigInt(f.padEnd(SCALE, "0"));
  return neg ? -units : units;
}

/** Units → canonical string with 2 decimals minimum ("12.5000" → "12.50"). */
export function fromUnits(u: bigint): string {
  const neg = u < 0n;
  const abs = neg ? -u : u;
  const int = abs / FACTOR;
  let frac = (abs % FACTOR).toString().padStart(SCALE, "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `${neg ? "-" : ""}${int}.${frac}`;
}

export function sum(values: string[]): string {
  return fromUnits(values.reduce((acc, v) => acc + toUnits(v), 0n));
}

export function compare(a: string, b: string): -1 | 0 | 1 {
  const d = toUnits(a) - toUnits(b);
  return d === 0n ? 0 : d < 0n ? -1 : 1;
}

export function isPositive(v: string): boolean {
  return toUnits(v) > 0n;
}

/** Normalises a DB numeric string ("12.5000") to canonical form. */
export function normalise(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "0.00";
  return fromUnits(toUnits(typeof v === "number" ? v.toFixed(SCALE) : v));
}
