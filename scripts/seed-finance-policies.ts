/**
 * Local testing only: turns on YPF Finance's default approval policies (the
 * Delegation-of-Authority matrix in modules/finance/policies.ts), so
 * documents can be sent for approval.
 *
 *   npm run script -- seed-finance-policies
 *
 * Policies go through the normal platform-core path: drafted by one person
 * (the seeded super admin) and activated by another (the Executive Director
 * test account), as the two-person rule requires. Idempotent: document types
 * that already have an active policy are skipped.
 *
 * In production, the finance lead reviews each policy and two people draft
 * and activate it through /api/v1/core/workflows/policies.
 */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApprovalPolicies } from "@/modules/core/db/schema";
import type { Actor } from "@/modules/core/public";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import {
  DEFAULT_BILL_POLICY,
  DEFAULT_BUDGET_POLICY,
  DEFAULT_CASH_ADVANCE_POLICY,
  DEFAULT_EXPENSE_CLAIM_POLICY,
  DEFAULT_MANUAL_JOURNAL_POLICY,
  DEFAULT_PAYMENT_VOUCHER_POLICY,
  DEFAULT_SPEND_REQUEST_POLICY,
  FinanceWorkflows,
} from "@/modules/finance/public";

const POLICIES: [string, unknown][] = [
  [FinanceWorkflows.MANUAL_JOURNAL, DEFAULT_MANUAL_JOURNAL_POLICY],
  [FinanceWorkflows.BUDGET, DEFAULT_BUDGET_POLICY],
  [FinanceWorkflows.SPEND_REQUEST, DEFAULT_SPEND_REQUEST_POLICY],
  [FinanceWorkflows.EXPENSE_CLAIM, DEFAULT_EXPENSE_CLAIM_POLICY],
  [FinanceWorkflows.CASH_ADVANCE, DEFAULT_CASH_ADVANCE_POLICY],
  [FinanceWorkflows.BILL, DEFAULT_BILL_POLICY],
  [FinanceWorkflows.PAYMENT_VOUCHER, DEFAULT_PAYMENT_VOUCHER_POLICY],
];

async function actor(email: string): Promise<Actor> {
  const [row] = await dbClient.db.select({ id: Constituents.id }).from(Constituents).where(eq(Constituents.email, email));
  if (!row) throw new Error(`No account for ${email}. Run seed-test-users first.`);
  return { type: "USER", constituentId: row.id, email, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("seed-finance-policies is for local testing only");
  await dbClient.initialize();
  const author = await actor("admin@ypfafrica.org");
  const approver = await actor("executives@ypfafrica.org");
  for (const [docType, rules] of POLICIES) {
    const [active] = await dbClient.db.select({ id: ApprovalPolicies.id }).from(ApprovalPolicies).where(and(eq(ApprovalPolicies.docType, docType), eq(ApprovalPolicies.status, "ACTIVE")));
    if (active) {
      console.log(`  = ${docType} already active`);
      continue;
    }
    const draft = await createPolicyDraft({ docType, rules }, author);
    await activatePolicy(draft.id, approver);
    console.log(`  + ${docType}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`\n❌ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
