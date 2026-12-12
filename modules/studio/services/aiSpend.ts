/**
 * AI spend guard, used by every Studio feature that calls the AI gateway.
 *
 *   - `guardAiSpend` throws ApiError 402 "AI_BUDGET_EXCEEDED" when the monthly cap or the
 *     person's cap would be passed, and otherwise returns the price (GHS, 2 dp string).
 *   - `recordAiSpend` writes one `studio.ai_usage` row in the caller's transaction. Call it only after the gateway succeeded.
 * AI in Studio is advisory: a person always reviews and applies the result.
 * The implementation lives in ./ai/spend.ts; this file keeps the signatures other areas import.
 */
import type { DbOrTx } from "@/modules/core/public";
import { guardAiSpend as guard, recordAiSpend as record, type AiSpendInput } from "./ai/spend";

export type { AiSpendInput };

export async function guardAiSpend(input: AiSpendInput): Promise<{ priceGhs: string }> {
  return guard(input);
}

export async function recordAiSpend(input: AiSpendInput & { refKind?: string; refId?: string; subject?: string; db?: DbOrTx }): Promise<void> {
  await record(input);
}
