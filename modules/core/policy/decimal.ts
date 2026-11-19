/**
 * Exact comparison of non-negative decimal money strings ("20000", "1999.99").
 * Money never goes through JS floating point in policy decisions.
 */
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]{1,4})?$/;

export function isDecimalString(v: unknown): v is string {
  return typeof v === "string" && DECIMAL.test(v);
}

/** Returns -1, 0 or 1. Throws on malformed input. */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  if (!isDecimalString(a) || !isDecimalString(b)) {
    throw new Error(`Not a non-negative decimal string: "${a}" / "${b}"`);
  }
  const [ai, af = ""] = a.split(".");
  const [bi, bf = ""] = b.split(".");
  if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
  if (ai !== bi) return ai < bi ? -1 : 1;
  const fa = af.padEnd(4, "0");
  const fb = bf.padEnd(4, "0");
  if (fa === fb) return 0;
  return fa < fb ? -1 : 1;
}
