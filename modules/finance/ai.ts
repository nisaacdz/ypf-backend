/**
 * Finance AI features and prompts (registered with the core AI gateway).
 * The AI reads and suggests; people confirm every field before anything
 * is submitted or posted.
 */
import { z } from "zod";
import { defineAiFeature, definePrompt } from "@/modules/core/public";

export const FinanceAi = {
  RECEIPT_EXTRACTION: "finance.receipt_extraction",
  RECEIPT_PROMPT: "finance.receipt_extract",
} as const;

export const ReceiptExtraction = z.object({
  merchant: z.string().nullable(),
  receiptDate: z.string().nullable().describe("YYYY-MM-DD as printed on the receipt, or null"),
  total: z.string().nullable().describe("Grand total as a plain decimal, e.g. 245.50, or null"),
  currency: z.string().nullable().describe("ISO 4217 code, e.g. GHS, or null"),
  receiptNumber: z.string().nullable(),
  taxes: z.array(z.object({ name: z.string(), amount: z.string() })),
  items: z.array(z.object({ description: z.string(), amount: z.string().nullable() })),
  suggestedAccountCode: z.string().nullable().describe("Best matching expense account code from the list, or null"),
  confidence: z.object({ merchant: z.number(), receiptDate: z.number(), total: z.number() }),
  notes: z.string().nullable().describe("Anything a reviewer should know: unreadable parts, handwritten changes, signs of editing"),
});
export type ReceiptExtraction = z.infer<typeof ReceiptExtraction>;

let registered = false;

export function registerFinanceAi(): void {
  if (registered) return;
  registered = true;

  defineAiFeature({
    key: FinanceAi.RECEIPT_EXTRACTION,
    module: "finance",
    label: "Receipt reading",
    description: "Reads receipt photos and PDFs to pre-fill expense claim lines and suggest an expense account.",
    defaultEnabled: true,
  });

  definePrompt({
    id: FinanceAi.RECEIPT_PROMPT,
    version: 1,
    feature: FinanceAi.RECEIPT_EXTRACTION,
    effort: "low",
    maxTokens: 2048,
    dataClass: "CONFIDENTIAL",
    output: ReceiptExtraction,
    system: [
      "You read receipts and invoices submitted with expense claims at YPF Africa, a youth-led non-profit in Ghana.",
      "Extract exactly what is printed. Never guess: use null when a value is missing or unreadable, and give low confidence (0 to 1) when unsure.",
      "Totals are the final amount paid, including taxes and levies (e.g. VAT, NHIL, GETFund), written as a plain decimal without currency symbols or thousands separators.",
      "Ghana receipts are usually in GHS (cedi signs ₵, GH₵, GHC). Dates are often day-first; convert to YYYY-MM-DD.",
      "Pick suggestedAccountCode only from the expense accounts provided, or null if none fits.",
      "Mention in notes anything that suggests the receipt was altered, is a duplicate copy, or is not a receipt at all.",
    ].join(" "),
  });
}
