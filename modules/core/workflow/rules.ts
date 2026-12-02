/**
 * Approval-policy rules (the Delegation-of-Authority matrix) and how a
 * submission's facts turn into a concrete chain of steps. Pure, no I/O.
 *
 * Example (finance spend, from the confirmed v1 baseline):
 *   {
 *     "currency": "GHS",
 *     "bands": [
 *       { "upTo": "2000",   "steps": [BH] },
 *       { "upTo": "20000",  "steps": [BH, FD] },
 *       { "upTo": "100000", "steps": [BH, FD, ED] },
 *       { "upTo": null,     "steps": [BH, FD, ED, BOARD] }
 *     ]
 *   }
 * where each step is e.g.
 *   { "name": "Budget holder", "permission": "finance.spend.approve", "scope": "resource", "slaHours": 48 }
 */
import { createHash } from "crypto";
import { z } from "zod";
import { compareDecimal, isDecimalString } from "../policy/decimal";
import { stableStringify } from "../idempotency/requestHash";
import { SCOPE_TYPES, type ScopeType } from "../policy/registry";

const Condition = z.object({
  /** Dotted path into the facts, e.g. "fund.restricted" or "payeeIsNew". */
  fact: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/),
  equals: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  in: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).optional(),
  exists: z.boolean().optional(),
});

export const StepRuleSchema = z.object({
  name: z.string().trim().min(1).max(80),
  permission: z.string().min(5).max(120),
  /** "resource": the submission's own scope (e.g. its project); "global": anyone with a global grant. */
  scope: z.enum(["resource", "global"]).default("resource"),
  minApprovers: z.number().int().min(1).max(5).default(1),
  requireStepUp: z.boolean().default(false),
  slaHours: z.number().int().min(1).max(24 * 30).nullable().default(null),
  /** All conditions must hold for the step to be included. */
  when: z.array(Condition).max(10).default([]),
});

export const BandSchema = z.object({
  /** Inclusive upper bound as a decimal string; null = no limit (must be last). */
  upTo: z.string().refine(isDecimalString, "upTo must be a decimal string").nullable(),
  steps: z.array(StepRuleSchema).max(10),
});

export const PolicyRulesSchema = z
  .object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    bands: z.array(BandSchema).min(1).max(20),
  })
  .superRefine((rules, ctx) => {
    const last = rules.bands.length - 1;
    rules.bands.forEach((b, i) => {
      if (b.upTo === null && i !== last) {
        ctx.addIssue({ code: "custom", message: "Only the last band may have upTo: null" });
      }
      const prev = i > 0 ? rules.bands[i - 1].upTo : null;
      if (i > 0 && prev !== null && b.upTo !== null && compareDecimal(b.upTo, prev) <= 0) {
        ctx.addIssue({ code: "custom", message: "Band limits must increase" });
      }
    });
    if (rules.bands[last].upTo !== null) {
      ctx.addIssue({ code: "custom", message: "The last band must have upTo: null so every amount is covered" });
    }
  });

export type PolicyRules = z.infer<typeof PolicyRulesSchema>;
export type StepRule = z.infer<typeof StepRuleSchema>;

/** What a submission is judged on. Frozen and hashed at submission. */
export interface WorkflowFacts {
  amount?: { value: string; currency: string };
  /** The resource's own scope, used by steps with scope "resource". */
  scope?: { type: ScopeType; id: string };
  /** Who raised the request (defaults to the submitter). */
  createdBy: string;
  [k: string]: unknown;
}

export interface ResolvedStep {
  stepIndex: number;
  name: string;
  permission: string;
  scopeType: ScopeType;
  scopeId: string | null;
  minApprovers: number;
  requireStepUp: boolean;
  slaHours: number | null;
}

export function hashFacts(facts: WorkflowFacts): string {
  return createHash("sha256").update(stableStringify(facts)).digest("hex");
}

function factAt(facts: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, key) => {
    if (cur && typeof cur === "object" && key in (cur as Record<string, unknown>)) {
      return (cur as Record<string, unknown>)[key];
    }
    return undefined;
  }, facts);
}

export function conditionHolds(cond: z.infer<typeof Condition>, facts: Record<string, unknown>): boolean {
  const v = factAt(facts, cond.fact);
  if (cond.exists !== undefined && (v !== undefined && v !== null) !== cond.exists) return false;
  if (cond.equals !== undefined && v !== cond.equals) return false;
  if (cond.in !== undefined && !cond.in.includes(v as string | number | boolean)) return false;
  return true;
}

export class WorkflowRuleError extends Error {}

/** Picks the amount band and resolves the steps that apply to these facts. */
export function resolveSteps(rules: PolicyRules, facts: WorkflowFacts): ResolvedStep[] {
  let band = rules.bands[rules.bands.length - 1];
  if (facts.amount) {
    if (facts.amount.currency !== rules.currency) {
      throw new WorkflowRuleError(
        `This approval policy is in ${rules.currency}; the request is in ${facts.amount.currency}`,
      );
    }
    if (!isDecimalString(facts.amount.value)) throw new WorkflowRuleError("Invalid amount");
    band =
      rules.bands.find((b) => b.upTo === null || compareDecimal(facts.amount!.value, b.upTo) <= 0) ??
      band;
  } else if (rules.bands.length > 1) {
    throw new WorkflowRuleError("This approval policy uses amount bands, so the request needs an amount");
  }

  const steps = band.steps.filter((s) => s.when.every((c) => conditionHolds(c, facts)));
  return steps.map((s, i) => {
    if (s.scope === "resource" && !facts.scope) {
      throw new WorkflowRuleError(`Step "${s.name}" needs the request's scope (facts.scope)`);
    }
    if (s.scope === "resource" && !SCOPE_TYPES.includes(facts.scope!.type)) {
      throw new WorkflowRuleError(`Unknown scope type "${facts.scope!.type}"`);
    }
    return {
      stepIndex: i,
      name: s.name,
      permission: s.permission,
      scopeType: s.scope === "global" ? "global" : facts.scope!.type,
      scopeId: s.scope === "global" ? null : facts.scope!.id,
      minApprovers: s.minApprovers,
      requireStepUp: s.requireStepUp,
      slaHours: s.slaHours,
    };
  });
}
