/**
 * Removes personal identifiers from text before it leaves YPF for an AI
 * provider. Each match becomes a stable placeholder such as [EMAIL_1]; the
 * map lets the caller restore values for display if it is allowed to.
 *
 * This is defence in depth. Features must still avoid sending restricted
 * fields at all (bank numbers, salaries, IDs) and use tool results with masked
 * values instead.
 */

export interface RedactionResult {
  text: string;
  /** Placeholder → original value. Never log or persist this. */
  map: Map<string, string>;
  counts: Record<string, number>;
}

// Order matters: specific patterns before the generic long-number one.
const PATTERNS: [kind: string, re: RegExp][] = [
  ["EMAIL", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  // Ghana Card: GHA-123456789-0
  ["GHANA_CARD", /\bGHA-?\d{9}-?\d\b/gi],
  // Ghana phone numbers: +233 24 412 3456 / 0244123456 / 233244123456
  ["PHONE", /(?:\+?233[\s-]?|\b0)(?:2|5)\d(?:[\s-]?\d){7}\b/g],
  // Generic international numbers with a leading + (e.g. +234 803 123 4567)
  ["PHONE", /\+\d{1,3}(?:[\s-]?\d){7,12}\b/g],
  // GRA TIN: P0012345678 / C0012345678 / G...
  ["TIN", /\b[PCGQV]00\d{8}\b/g],
  // Card / bank account numbers: 10–19 digits, optionally grouped
  ["ACCOUNT_NUMBER", /\b\d(?:[\s-]?\d){9,18}\b/g],
];

export function redactPii(input: string): RedactionResult {
  const map = new Map<string, string>();
  const reverse = new Map<string, string>();
  const counts: Record<string, number> = {};
  let text = input;

  for (const [kind, re] of PATTERNS) {
    text = text.replace(re, (match) => {
      if (/^\[[A-Z_]+_\d+\]$/.test(match)) return match;
      const existing = reverse.get(match);
      if (existing) return existing;
      counts[kind] = (counts[kind] ?? 0) + 1;
      const placeholder = `[${kind}_${counts[kind]}]`;
      map.set(placeholder, match);
      reverse.set(match, placeholder);
      return placeholder;
    });
  }
  return { text, map, counts };
}

/** Puts original values back (only for display to someone allowed to see them). */
export function restorePii(text: string, map: Map<string, string>): string {
  return text.replace(/\[[A-Z_]+_\d+\]/g, (p) => map.get(p) ?? p);
}

/** Redacts every string inside a JSON-like value (for tool results). */
export function redactDeep<T>(value: T, counts: Record<string, number> = {}): T {
  if (typeof value === "string") {
    const r = redactPii(value);
    for (const [k, n] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + n;
    return r.text as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, counts)) as unknown as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactDeep(v, counts)]),
    ) as T;
  }
  return value;
}
