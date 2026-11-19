/** Pure tests: withholding tax maths, account-name matching, masking. */
import { describe, it, expect } from "vitest";
import { last4, nameMatchScore, normaliseAccountNumber, withholdingTax } from "@/modules/finance/domain/payables";

describe("withholding tax", () => {
  it("computes gross × rate, rounded half-up to the pesewa, once", () => {
    expect(withholdingTax("1000.00", "7.5")).toBe("75.00");
    expect(withholdingTax("1000", "3")).toBe("30.00");
    expect(withholdingTax("333.33", "7.5")).toBe("25.00"); // 24.99975
    expect(withholdingTax("100.10", "5")).toBe("5.01"); // 5.005 → up
    expect(withholdingTax("0.066", "7.5")).toBe("0.00"); // 0.00495 → down (no double rounding)
    expect(withholdingTax("12345.67", "0")).toBe("0.00");
  });
});

describe("account name matching", () => {
  it("ignores case, punctuation and company suffixes", () => {
    expect(nameMatchScore("Kofi Prints", "KOFI PRINTS AND SIGNS LTD")).toBe(1);
    expect(nameMatchScore("Ama's Catering Services", "AMAS CATERING SERVICES LIMITED")).toBeGreaterThanOrEqual(0.6);
    expect(nameMatchScore("Kofi Prints", "Yaw Mensah")).toBe(0);
    expect(nameMatchScore("Ltd", "Limited")).toBe(0);
  });

  it("masks and normalises numbers", () => {
    expect(last4("0244 123 456")).toBe("3456");
    expect(last4("12")).toBe("**12");
    expect(normaliseAccountNumber("0244-123 456")).toBe("0244123456");
  });
});
