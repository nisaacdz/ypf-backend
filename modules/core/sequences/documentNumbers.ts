/**
 * Gap-free document numbers, e.g. "PV-GH-2027-000123".
 *
 * The counter row is incremented inside the caller's transaction and stays
 * row-locked until that transaction ends. If the transaction rolls back, the
 * number is never used, which is what auditors expect. The function only
 * accepts a `Tx` so it can't be called outside a transaction by mistake.
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../db/types";

export interface DocumentNumberSpec {
  /** Short document code, e.g. "PV", "JE", "EMP". */
  docType: string;
  /** Usually the entity code, e.g. "GH". */
  scope: string;
  /** Reset period, e.g. "2027". Omit for a counter that never resets. */
  period?: string;
  /** Zero-padding width of the counter. Default 6. */
  width?: number;
}

const CODE = /^[A-Z][A-Z0-9]{0,9}$/;
const PERIOD = /^[0-9A-Z-]{1,10}$/;

export function validateSpec(spec: DocumentNumberSpec): void {
  if (!CODE.test(spec.docType)) throw new Error(`Invalid docType "${spec.docType}"`);
  if (!CODE.test(spec.scope)) throw new Error(`Invalid scope "${spec.scope}"`);
  if (spec.period !== undefined && !PERIOD.test(spec.period)) {
    throw new Error(`Invalid period "${spec.period}"`);
  }
  const width = spec.width ?? 6;
  if (!Number.isInteger(width) || width < 1 || width > 12) {
    throw new Error(`Invalid width ${width}`);
  }
}

export function formatDocumentNumber(spec: DocumentNumberSpec, value: number): string {
  const width = spec.width ?? 6;
  const counter = String(value).padStart(width, "0");
  return [spec.docType, spec.scope, spec.period, counter]
    .filter((p) => p !== undefined && p !== "")
    .join("-");
}

export async function nextDocumentNumber(
  tx: Tx,
  spec: DocumentNumberSpec,
): Promise<{ value: number; number: string }> {
  validateSpec(spec);
  const period = spec.period ?? "-";
  const rows = await tx.execute<{ last_value: string }>(sql`
    INSERT INTO core.document_sequences (doc_type, scope, period, last_value)
    VALUES (${spec.docType}, ${spec.scope}, ${period}, 1)
    ON CONFLICT (doc_type, scope, period)
    DO UPDATE SET last_value = core.document_sequences.last_value + 1,
                  updated_at = now()
    RETURNING last_value
  `);
  const value = Number(rows[0].last_value);
  return { value, number: formatDocumentNumber(spec, value) };
}
