/**
 * Removes secrets and restricted values from objects before they are written
 * to the audit log. The audit log is append-only, so anything written there
 * can never be removed. Redact first, always.
 */

const SENSITIVE_KEY =
  /(password|passcode|secret|token|otp|pin$|cvv|apikey|api_key|privatekey|private_key|authorization|cookie|_enc$|Enc$)/i;

/** Keys that hold restricted identifiers: kept, but masked to the last 4 chars. */
const MASKED_KEY =
  /(accountno|account_no|accountnumber|account_number|momonumber|momo_number|momono|momo_no|nationalid|national_id|ssnit|tin$|iban)/i;

export const REDACTED = "[REDACTED]";

export function maskTail(value: string, visible = 4): string {
  const s = String(value);
  if (s.length <= visible) return "*".repeat(s.length);
  return "*".repeat(s.length - visible) + s.slice(-visible);
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((v) => redact(v, depth + 1)) as unknown as T;
  }
  if (value instanceof Date) return value;
  if (typeof value !== "object") return value;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(k)) {
      out[k] = REDACTED;
    } else if (MASKED_KEY.test(k) && (typeof v === "string" || typeof v === "number")) {
      out[k] = maskTail(String(v));
    } else {
      out[k] = redact(v, depth + 1);
    }
  }
  return out as T;
}
