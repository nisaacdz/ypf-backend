/**
 * Expense-claim policy checks (pure). Each problem on a line is either:
 *  - BLOCK:   the claim can't be submitted until it's fixed, or
 *  - JUSTIFY: allowed with a written justification on the line, and flagged
 *             to every approver.
 *
 * These are the structured rules from the Finance Policy. Thresholds come
 * from ledger settings so the Finance Director can tune them.
 */
import { compare, isMoney } from "./money";

export interface ClaimPolicySettings {
  /** Lines above this amount need a receipt (or a justification). */
  receiptRequiredAbove: string;
  /** Receipts older than this many days at submission need a justification. */
  maxReceiptAgeDays: number;
}

export const DEFAULT_CLAIM_POLICY: ClaimPolicySettings = {
  receiptRequiredAbove: "50.00",
  maxReceiptAgeDays: 90,
};

export interface LineForPolicy {
  lineNo: number;
  expenseDate: string;
  amount: string;
  hasReceipt: boolean;
  receipt?: { total: string | null; currency: string | null; receiptDate: string | null } | null;
  duplicate?: { kind: "EXACT" | "NEAR"; claimNumber: string | null } | null;
  justification?: string | null;
}

export type FlagSeverity = "BLOCK" | "JUSTIFY";

export interface PolicyFlag {
  code: string;
  severity: FlagSeverity;
  message: string;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

export function lineFlags(line: LineForPolicy, claimCurrency: string, settings: ClaimPolicySettings, today: string): PolicyFlag[] {
  const flags: PolicyFlag[] = [];
  if (line.expenseDate > today) {
    flags.push({ code: "FUTURE_DATE", severity: "BLOCK", message: "The expense date is in the future." });
  }
  if (line.duplicate?.kind === "EXACT") {
    flags.push({
      code: "DUPLICATE_RECEIPT",
      severity: "BLOCK",
      message: `This exact receipt is already claimed${line.duplicate.claimNumber ? ` on ${line.duplicate.claimNumber}` : ""}.`,
    });
  } else if (line.duplicate?.kind === "NEAR") {
    flags.push({
      code: "POSSIBLE_DUPLICATE",
      severity: "JUSTIFY",
      message: `This looks like a receipt already claimed${line.duplicate.claimNumber ? ` on ${line.duplicate.claimNumber}` : ""}.`,
    });
  }
  if (!line.hasReceipt && compare(line.amount, settings.receiptRequiredAbove) > 0) {
    flags.push({ code: "RECEIPT_REQUIRED", severity: "JUSTIFY", message: `Expenses over ${settings.receiptRequiredAbove} need a receipt.` });
  }
  if (line.expenseDate <= today && daysBetween(line.expenseDate, today) > settings.maxReceiptAgeDays) {
    flags.push({ code: "RECEIPT_TOO_OLD", severity: "JUSTIFY", message: `The expense is more than ${settings.maxReceiptAgeDays} days old.` });
  }
  const r = line.receipt;
  if (r?.total && isMoney(r.total) && compare(line.amount, r.total) > 0) {
    flags.push({ code: "AMOUNT_ABOVE_RECEIPT", severity: "JUSTIFY", message: `The amount claimed is more than the receipt total (${r.total}).` });
  }
  if (r?.currency && r.currency !== claimCurrency) {
    flags.push({ code: "RECEIPT_CURRENCY", severity: "JUSTIFY", message: `The receipt is in ${r.currency}; claims are paid in ${claimCurrency}.` });
  }
  if (r?.receiptDate && r.receiptDate !== line.expenseDate) {
    flags.push({ code: "RECEIPT_DATE_MISMATCH", severity: "JUSTIFY", message: `The receipt is dated ${r.receiptDate}.` });
  }
  return flags;
}

export interface ClaimPolicyResult {
  lines: { lineNo: number; flags: PolicyFlag[]; justified: boolean }[];
  /** Any BLOCK flag, or a JUSTIFY flag with no justification. */
  canSubmit: boolean;
  hasFlags: boolean;
  problems: string[];
}

export function evaluateClaimPolicy(lines: LineForPolicy[], claimCurrency: string, settings: ClaimPolicySettings, today: string): ClaimPolicyResult {
  const out = lines.map((l) => {
    const flags = lineFlags(l, claimCurrency, settings, today);
    return { lineNo: l.lineNo, flags, justified: !!l.justification?.trim() };
  });
  const problems: string[] = [];
  for (const l of out) {
    for (const f of l.flags) {
      if (f.severity === "BLOCK") problems.push(`Line ${l.lineNo}: ${f.message}`);
      else if (!l.justified) problems.push(`Line ${l.lineNo}: ${f.message} Add a justification to continue.`);
    }
  }
  return { lines: out, canSubmit: problems.length === 0, hasFlags: out.some((l) => l.flags.length > 0), problems };
}

// ─── Perceptual hash (dHash) ────────────────────────────────────────────────

/** 64-bit difference hash from a 9×8 grayscale thumbnail (row-major pixels). */
export function dHashFromPixels(pixels: Uint8Array | Buffer): string {
  if (pixels.length !== 72) throw new Error("dHash needs a 9×8 grayscale image");
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits = (bits << 1n) | (pixels[y * 9 + x] > pixels[y * 9 + x + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export function hammingDistance(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x > 0n) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** Same receipt photographed twice: perceptual hashes within this distance. */
export const NEAR_DUPLICATE_DISTANCE = 6;

export function normaliseMerchant(m: string | null | undefined): string {
  return (m ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}
