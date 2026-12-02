/**
 * Pure and file-level tests for expense claims: policy flags, perceptual
 * hashing, receipt normalisation (EXIF stripping, type sniffing), and how
 * receipt images/PDFs are sent to Claude.
 */
import { describe, it, expect } from "vitest";
import sharp from "sharp";
import { evaluateClaimPolicy, dHashFromPixels, hammingDistance, DEFAULT_CLAIM_POLICY, type LineForPolicy } from "@/modules/finance/domain/claimPolicy";
import { normaliseReceipt } from "@/modules/finance/services/receipts";
import { buildAnthropicParams } from "@/modules/core/ai/providers/anthropic";
import { testImage } from "../receiptImages";

const base: LineForPolicy = { lineNo: 1, expenseDate: "2026-11-10", amount: "100.00", hasReceipt: true, receipt: null };
const today = "2026-11-19";

describe("claim policy", () => {
  const run = (l: Partial<LineForPolicy>) => evaluateClaimPolicy([{ ...base, ...l }], "GHS", DEFAULT_CLAIM_POLICY, today);
  const codes = (l: Partial<LineForPolicy>) => run(l).lines[0].flags.map((f) => f.code);

  it("passes a clean line", () => {
    expect(run({})).toMatchObject({ canSubmit: true, hasFlags: false, problems: [] });
  });

  it("blocks future dates and exact duplicate receipts", () => {
    expect(run({ expenseDate: "2026-11-25" }).canSubmit).toBe(false);
    const dup = run({ duplicate: { kind: "EXACT", claimNumber: "EC-GH-2026-000003" }, justification: "please" });
    expect(dup.canSubmit).toBe(false); // justification can't override a BLOCK
    expect(dup.problems[0]).toMatch(/EC-GH-2026-000003/);
  });

  it("needs a justification for soft problems", () => {
    expect(codes({ hasReceipt: false, amount: "50.01" })).toEqual(["RECEIPT_REQUIRED"]);
    expect(codes({ hasReceipt: false, amount: "50.00" })).toEqual([]);
    expect(codes({ expenseDate: "2026-08-01" })).toEqual(["RECEIPT_TOO_OLD"]);
    expect(codes({ receipt: { total: "90.00", currency: "USD", receiptDate: "2026-11-09" } })).toEqual(["AMOUNT_ABOVE_RECEIPT", "RECEIPT_CURRENCY", "RECEIPT_DATE_MISMATCH"]);
    expect(codes({ duplicate: { kind: "NEAR", claimNumber: null } })).toEqual(["POSSIBLE_DUPLICATE"]);
    expect(run({ hasReceipt: false, amount: "500" }).canSubmit).toBe(false);
    expect(run({ hasReceipt: false, amount: "500", justification: "Taxi driver had no receipts" })).toMatchObject({ canSubmit: true, hasFlags: true });
  });
});

describe("perceptual hash", () => {
  it("is stable for the same picture, close for a re-shot, far for a different receipt", async () => {
    const hash = async (b: Buffer) => dHashFromPixels(await sharp(b).grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer());
    const a = await hash(await testImage(1));
    expect(await hash(await testImage(1))).toBe(a);
    expect(hammingDistance(a, await hash(await testImage(1, { brightness: 12 })))).toBeLessThanOrEqual(6);
    expect(hammingDistance(a, await hash(await testImage(9)))).toBeGreaterThan(6);
    expect(hammingDistance("ffffffffffffffff", "0000000000000000")).toBe(64);
  });
});

describe("receipt normalisation", () => {
  it("re-encodes images as JPEG and strips metadata", async () => {
    const original = await testImage(3, { exif: true });
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const n = await normaliseReceipt(original);
    expect(n.mimeType).toBe("image/jpeg");
    expect((await sharp(n.buffer).metadata()).exif).toBeUndefined();
    expect(n.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(n.dhash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("accepts PDFs as they are and rejects other files whatever their name", async () => {
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
    const n = await normaliseReceipt(pdf);
    expect(n).toMatchObject({ mimeType: "application/pdf", dhash: null });
    await expect(normaliseReceipt(Buffer.from("MZ this is really an exe"))).rejects.toMatchObject({ code: "UNSUPPORTED_FILE" });
    await expect(normaliseReceipt(Buffer.alloc(0))).rejects.toThrow(/empty/);
  });
});

describe("attachments to Claude", () => {
  it("sends images as image blocks and PDFs as document blocks, before the text", () => {
    const params = buildAnthropicParams({
      model: "claude-opus-5-5",
      system: "s",
      maxTokens: 1024,
      effort: "low",
      messages: [
        {
          role: "user",
          content: [
            { type: "attachment", mediaType: "image/jpeg", base64: "AAAA", label: "receipt" },
            { type: "attachment", mediaType: "application/pdf", base64: "BBBB", label: "invoice" },
            { type: "text", text: "Read this receipt." },
          ],
        },
      ],
    });
    expect(params.messages[0].content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "BBBB" }, title: "invoice" },
      { type: "text", text: "Read this receipt." },
    ]);
  });
});
