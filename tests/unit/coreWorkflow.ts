/**
 * Pure tests: approval-policy validation, band/condition resolution and
 * approver eligibility (segregation of duties, delegation, limits, MFA).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { PolicyRulesSchema, resolveSteps, hashFacts, type PolicyRules } from "@/modules/core/workflow/rules";
import { checkEligibility } from "@/modules/core/workflow/engine";
import { definePermission, defineRole, resetRegistry } from "@/modules/core/policy/registry";
import { withinApprovalLimit } from "@/modules/core/policy/rules";
import type { Subject } from "@/modules/core/policy/engine";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const step = (name: string, permission: string, extra: Record<string, unknown> = {}) => ({ name, permission, ...extra });

const rules: PolicyRules = PolicyRulesSchema.parse({
  currency: "GHS",
  bands: [
    { upTo: "2000", steps: [step("Budget holder", "wf.spend.approve")] },
    { upTo: "20000", steps: [step("Budget holder", "wf.spend.approve"), step("Finance director", "wf.spend.approve_fd", { scope: "global" })] },
    {
      upTo: null,
      steps: [
        step("Budget holder", "wf.spend.approve"),
        step("Finance director", "wf.spend.approve_fd", { scope: "global", requireStepUp: true }),
        step("Board", "wf.spend.approve_board", { scope: "global", minApprovers: 2, when: [{ fact: "fund.restricted", equals: true }] }),
      ],
    },
  ],
});

describe("approval policy rules", () => {
  const facts = (value: string, extra: Record<string, unknown> = {}) => ({
    amount: { value, currency: "GHS" },
    scope: { type: "project" as const, id: PROJECT },
    createdBy: "requester",
    ...extra,
  });

  it("picks the band by amount (inclusive upper bounds)", () => {
    expect(resolveSteps(rules, facts("2000")).map((s) => s.name)).toEqual(["Budget holder"]);
    expect(resolveSteps(rules, facts("2000.01")).map((s) => s.name)).toEqual(["Budget holder", "Finance director"]);
    expect(resolveSteps(rules, facts("20000")).length).toBe(2);
    expect(resolveSteps(rules, facts("500000")).map((s) => s.name)).toEqual(["Budget holder", "Finance director"]);
  });

  it("includes conditional steps only when their facts hold", () => {
    const steps = resolveSteps(rules, facts("500000", { fund: { restricted: true } }));
    expect(steps.map((s) => s.name)).toEqual(["Budget holder", "Finance director", "Board"]);
    expect(steps[2]).toMatchObject({ minApprovers: 2, scopeType: "global", scopeId: null, stepIndex: 2 });
    expect(steps[0]).toMatchObject({ scopeType: "project", scopeId: PROJECT });
    expect(steps[1].requireStepUp).toBe(true);
  });

  it("rejects wrong currency, missing amount or missing scope", () => {
    expect(() => resolveSteps(rules, { ...facts("10"), amount: { value: "10", currency: "USD" } })).toThrow(/GHS/);
    expect(() => resolveSteps(rules, { createdBy: "x", scope: facts("1").scope })).toThrow(/amount/);
    expect(() => resolveSteps(rules, { amount: { value: "10", currency: "GHS" }, createdBy: "x" })).toThrow(/scope/);
  });

  it("validates the matrix shape", () => {
    const bad = (bands: unknown) => PolicyRulesSchema.safeParse({ currency: "GHS", bands }).success;
    expect(bad([{ upTo: "100", steps: [] }])).toBe(false); // last band must be open-ended
    expect(bad([{ upTo: "100", steps: [] }, { upTo: "50", steps: [] }, { upTo: null, steps: [] }])).toBe(false); // decreasing
    expect(bad([{ upTo: null, steps: [] }, { upTo: "5", steps: [] }])).toBe(false); // null not last
    expect(bad([{ upTo: "1e3", steps: [] }, { upTo: null, steps: [] }])).toBe(false); // not decimal
    expect(bad([{ upTo: "100", steps: [] }, { upTo: null, steps: [] }])).toBe(true);
  });

  it("hashes facts independently of key order", () => {
    expect(hashFacts({ createdBy: "a", amount: { value: "1", currency: "GHS" } })).toBe(
      hashFacts({ amount: { currency: "GHS", value: "1" }, createdBy: "a" }),
    );
    expect(hashFacts({ createdBy: "a", amount: { value: "1", currency: "GHS" } })).not.toBe(
      hashFacts({ createdBy: "a", amount: { value: "1.5", currency: "GHS" } }),
    );
  });
});

describe("approver eligibility", () => {
  beforeAll(() => {
    resetRegistry();
    definePermission({ key: "wf.spend.approve", module: "wf", description: "BH", rules: [withinApprovalLimit()] });
    definePermission({ key: "wf.spend.approve_fd", module: "wf", description: "FD" });
    defineRole({ key: "wf.budget_holder", module: "wf", label: "BH", permissions: ["wf.spend.approve"], scopeTypes: ["project"] });
    defineRole({ key: "wf.fd", module: "wf", label: "FD", permissions: ["wf.spend.approve_fd"], scopeTypes: ["global"] });
  });

  const subject = (id: string, grants: { role: string; scope: Subject["grants"][number]["scope"]; attributes?: Record<string, unknown> }[]): Subject => ({
    constituentId: id,
    grants: grants.map((g) => ({ attributes: {}, validFrom: new Date(0), validUntil: null, ...g })),
  });
  const bh = subject("bh", [{ role: "wf.budget_holder", scope: { type: "project", id: PROJECT }, attributes: { approvalLimit: "50000", currency: "GHS" } }]);
  const fd = subject("fd", [{ role: "wf.fd", scope: { type: "global" } }]);
  const nobody = subject("deputy", []);
  const bhStep = { permission: "wf.spend.approve", scopeType: "project", scopeId: PROJECT };
  const fdStep = { permission: "wf.spend.approve_fd", scopeType: "global", scopeId: null };
  const facts = (value = "1000", createdBy = "requester") => ({
    amount: { value, currency: "GHS" },
    scope: { type: "project" as const, id: PROJECT },
    createdBy,
  });

  it("allows an approver with the right scope and limit", () => {
    expect(checkEligibility({ actorSubject: bh, delegators: [], step: bhStep, facts: facts(), priorActors: new Set(["requester"]) })).toEqual({
      allowed: true,
      onBehalfOf: null,
      reason: null,
    });
  });

  it("blocks the requester and anyone who already acted", () => {
    expect(checkEligibility({ actorSubject: bh, delegators: [], step: bhStep, facts: facts("10", "bh"), priorActors: new Set() }).reason).toBe("SOD_SELF_APPROVAL");
    expect(checkEligibility({ actorSubject: fd, delegators: [], step: fdStep, facts: facts(), priorActors: new Set(["fd"]) }).reason).toBe("SOD_PRIOR_STEP");
  });

  it("enforces approval limits through the policy engine", () => {
    expect(checkEligibility({ actorSubject: bh, delegators: [], step: bhStep, facts: facts("60000"), priorActors: new Set() }).reason).toBe("OVER_APPROVAL_LIMIT");
  });

  it("lets a delegate act with the delegator's authority, but SoD covers both", () => {
    const viaFd = checkEligibility({ actorSubject: nobody, delegators: [{ subject: fd, permission: null }], step: fdStep, facts: facts(), priorActors: new Set() });
    expect(viaFd).toEqual({ allowed: true, onBehalfOf: "fd", reason: null });

    const filtered = checkEligibility({ actorSubject: nobody, delegators: [{ subject: fd, permission: "wf.spend.approve" }], step: fdStep, facts: facts(), priorActors: new Set() });
    expect(filtered.allowed).toBe(false);

    const fdAlreadyActed = checkEligibility({ actorSubject: nobody, delegators: [{ subject: fd, permission: null }], step: fdStep, facts: facts(), priorActors: new Set(["fd"]) });
    expect(fdAlreadyActed.allowed).toBe(false);

    const fdIsRequester = checkEligibility({ actorSubject: nobody, delegators: [{ subject: fd, permission: null }], step: fdStep, facts: facts("10", "fd"), priorActors: new Set() });
    expect(fdIsRequester.allowed).toBe(false);
  });

  it("MFA problems are not bypassed through delegation", () => {
    definePermission({ key: "wf.pay.release", module: "wf", description: "release", minAal: 2 });
    defineRole({ key: "wf.releaser", module: "wf", label: "R", permissions: ["wf.pay.release"], scopeTypes: ["global"] });
    const releaser = subject("rel", [{ role: "wf.releaser", scope: { type: "global" } }]);
    const deputy = subject("dep", [{ role: "wf.releaser", scope: { type: "global" } }]);
    const e = checkEligibility({
      actorSubject: deputy,
      delegators: [{ subject: releaser, permission: null }],
      step: { permission: "wf.pay.release", scopeType: "global", scopeId: null },
      facts: facts(),
      priorActors: new Set(),
      auth: { sessionId: "s", aal: 1, mfaVerifiedAt: null },
    });
    expect(e).toEqual({ allowed: false, onBehalfOf: null, reason: "MFA_REQUIRED" });
  });
});
