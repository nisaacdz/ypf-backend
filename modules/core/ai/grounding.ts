/**
 * Numeric grounding: every figure in an AI answer must come from data the
 * tools returned (or from the question itself). This catches invented
 * amounts before a finance user sees them.
 */

/** Numbers in text, normalised ("GHS 12,500.00" → "12500"). */
export function extractNumbers(text: string): string[] {
  const out: string[] = [];
  const re = /(?<![\w.])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|(?<![\w.])-?\d+(?:\.\d+)?/g;
  for (const m of text.matchAll(re)) out.push(normalise(m[0]));
  return out;
}

function normalise(n: string): string {
  let s = n.replace(/,/g, "");
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s.replace(/^(-?)0+(?=\d)/, "$1");
}

function collectEvidenceNumbers(value: unknown, into: Set<string>): void {
  if (value === null || value === undefined) return;
  if (typeof value === "number") {
    into.add(normalise(String(value)));
    // Also accept the rounded forms an answer might use.
    into.add(normalise(value.toFixed(2)));
    into.add(normalise(String(Math.round(value))));
    return;
  }
  if (typeof value === "string") {
    for (const n of extractNumbers(value)) {
      into.add(n);
      const f = Number(n);
      if (Number.isFinite(f)) into.add(normalise(String(Math.round(f))));
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v) => collectEvidenceNumbers(v, into));
    if (value.length > 0) into.add(String(value.length)); // "3 transactions"
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) collectEvidenceNumbers(v, into);
  }
}

export interface GroundingResult {
  grounded: boolean;
  ungrounded: string[];
}

/**
 * Returns figures in `answer` that don't appear in `evidence` or `question`.
 * Single digits and plausible years (1900–2100) are allowed by default,
 * because they're usually ordinals, counts or dates rather than amounts.
 */
export function checkGrounding(answer: string, evidence: unknown[], question = ""): GroundingResult {
  const known = new Set<string>();
  evidence.forEach((e) => collectEvidenceNumbers(e, known));
  extractNumbers(question).forEach((n) => known.add(n));

  const ungrounded = [...new Set(extractNumbers(answer))].filter((n) => {
    if (known.has(n)) return false;
    const v = Number(n);
    if (Number.isInteger(v) && Math.abs(v) < 10) return false;
    if (Number.isInteger(v) && v >= 1900 && v <= 2100) return false;
    return true;
  });
  return { grounded: ungrounded.length === 0, ungrounded };
}
