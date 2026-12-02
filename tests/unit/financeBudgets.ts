/**
 * Pure tests: budget line structure and matching, exact line amounts, and
 * which scope a spend request is approved in.
 */
import { describe, it, expect } from "vitest";
import { lineAmount, matchBudgetLine, splitOf, validateBudgetLines } from "@/modules/finance/domain/budget";
import { approvalScope } from "@/modules/finance/services/spendRequests";
import { DEFAULT_SPEND_REQUEST_POLICY } from "@/modules/finance/policies";
import { PolicyRulesSchema, resolveSteps } from "@/modules/core/workflow/rules";

describe("budget lines", () => {
  it("requires one dimension split per account and no duplicates", () => {
    expect(
      validateBudgetLines([
        { accountId: "5100", amount: "10000", fundId: "f", projectId: "p1" },
        { accountId: "5100", amount: "5000", fundId: "f", projectId: "p2" },
        { accountId: "6200", amount: "24000" },
      ]),
    ).toEqual([]);
    expect(
      validateBudgetLines([
        { accountId: "5100", amount: "10000", fundId: "f", projectId: "p1" },
        { accountId: "5100", amount: "5000", fundId: "f" },
      ])[0].message,
    ).toMatch(/same dimensions/);
    expect(validateBudgetLines([{ accountId: "6200", amount: "1" }, { accountId: "6200", amount: "2" }])[0].message).toMatch(/Duplicate/);
    expect(validateBudgetLines([{ accountId: "6200", amount: "-1" }])[0].message).toMatch(/zero or more/);
  });

  it("matches the line for an account and its split dimensions", () => {
    const lines = [
      { id: "a", accountId: "5100", fundId: "f", projectId: "p1" },
      { id: "b", accountId: "5100", fundId: "f", projectId: "p2" },
      { id: "c", accountId: "6200" },
    ];
    expect(matchBudgetLine(lines, "5100", { fundId: "f", projectId: "p2", chapterId: "ignored" })?.id).toBe("b");
    expect(matchBudgetLine(lines, "6200", { fundId: "anything" })?.id).toBe("c");
    expect(matchBudgetLine(lines, "5100", { fundId: "f", projectId: "p9" })).toBeNull(); // budgeted account, unbudgeted project
    expect(matchBudgetLine(lines, "7100", {})).toBeUndefined(); // account not budgeted at all
    expect(splitOf(lines[0])).toEqual(["fundId", "projectId"]);
  });

  it("computes quantity × unit cost exactly", () => {
    expect(lineAmount("3", "19.99")).toBe("59.97");
    expect(lineAmount("2.5", "0.10")).toBe("0.25");
    expect(lineAmount("0.33", "3.33")).toBe("1.0989");
  });
});

describe("spend request approval scope", () => {
  it("uses the one project, chapter or committee all lines share, else the entity", () => {
    const L = (x: Partial<Record<"projectId" | "chapterId" | "committeeId" | "departmentId", string | null>>) => ({ projectId: null, chapterId: null, committeeId: null, departmentId: null, ...x });
    expect(approvalScope("E", [L({ projectId: "p", chapterId: "c" }), L({ projectId: "p" })])).toEqual({ type: "project", id: "p" });
    expect(approvalScope("E", [L({ projectId: "p1" }), L({ projectId: "p2", chapterId: "c" }), L({ chapterId: "c" })])).toEqual({ type: "entity", id: "E" });
    expect(approvalScope("E", [L({ chapterId: "c" }), L({ chapterId: "c" })])).toEqual({ type: "chapter", id: "c" });
    expect(approvalScope("E", [L({})])).toEqual({ type: "entity", id: "E" });
  });
});

describe("default spend policy (confirmed DoA limits)", () => {
  const rules = PolicyRulesSchema.parse(DEFAULT_SPEND_REQUEST_POLICY);
  const facts = (value: string, overBudget = false) => ({
    amount: { value, currency: "GHS" },
    scope: { type: "project" as const, id: "p" },
    createdBy: "r",
    overBudget,
  });
  const names = (value: string, over = false) => resolveSteps(rules, facts(value, over)).map((s) => s.name);

  it("routes by amount band", () => {
    expect(names("2000")).toEqual(["Budget holder"]);
    expect(names("2000.01")).toEqual(["Budget holder", "Finance Director"]);
    expect(names("100000")).toEqual(["Budget holder", "Finance Director", "Executive Director"]);
    expect(names("100000.01")).toEqual(["Budget holder", "Finance Director", "Executive Director", "Board Treasurer"]);
  });

  it("adds the Finance Director to small over-budget requests", () => {
    expect(names("500", true)).toEqual(["Budget holder", "Finance Director (over budget)"]);
  });
});
