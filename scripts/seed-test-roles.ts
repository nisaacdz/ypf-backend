/**
 * Local testing only: give the accounts from `seed-test-users.ts` roles in
 * YPF Finance, People, Studio and Pulse, so each role can be tried by
 * signing in as someone who holds it.
 *
 *   npm run script -- seed-test-roles
 *
 * Run seed-test-users and setup-finance-ledger first. Grants go through the
 * normal platform-core path (assignRole), granted by the seeded super admin,
 * so separation-of-duties rules, the audit log and events all apply.
 * Idempotent: roles someone already holds are skipped.
 *
 * Refuses to run when NODE_ENV=production.
 *
 * Not seeded here, on purpose:
 *  - core.oversight_admin and core.board_member come from UMS: the super
 *    admin (admin@) and the Management Board committee (management@,
 *    management.member@).
 *  - studio.volunteer needs a chapter scope; invite volunteers from Studio.
 */
import { and, eq, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { assignRole, type Actor } from "@/modules/core/public";
import { LegalEntities, RoleAssignments } from "@/modules/core/db/schema";
import "@/modules/finance/public";
import "@/modules/hr/public";
import "@/modules/studio/public";
import "@/modules/pulse/public";

const GRANTER = "admin@ypfafrica.org";
const REASON = "Local test data (seed-test-roles)";
const inAYear = () => new Date(Date.now() + 365 * 86_400_000);

type Seed = { email: string; role: string; entity?: boolean; attributes?: Record<string, unknown>; until?: () => Date };

/**
 * Who gets what. Chosen so the two-person rules can be tested: the accountant
 * and treasurer are different people, payroll is prepared and approved by
 * different people, and each access admin holds no working role in that app.
 */
const ROLES: Seed[] = [
  // ── Finance ──
  { email: "finance@ypfafrica.org", role: "finance.director" },
  { email: "finance.member@ypfafrica.org", role: "finance.accountant" },
  { email: "sponsorship@ypfafrica.org", role: "finance.treasurer" },
  { email: "programs@ypfafrica.org", role: "finance.budget_holder", entity: true, attributes: { approvalLimit: "5000.00", currency: "GHS" } },
  { email: "executives@ypfafrica.org", role: "finance.executive_approver" },
  { email: "advisory@ypfafrica.org", role: "finance.board_approver" },
  { email: "institutional@ypfafrica.org", role: "finance.grants_manager" },
  { email: "records@ypfafrica.org", role: "finance.auditor", until: inAYear },
  { email: "sponsorship.member@ypfafrica.org", role: "finance.access_admin" },

  // ── People (HR) ──
  { email: "hr@ypfafrica.org", role: "hr.manager" },
  { email: "hr.member@ypfafrica.org", role: "hr.officer" },
  { email: "welfare@ypfafrica.org", role: "hr.payroll_officer" },
  { email: "welfare.member@ypfafrica.org", role: "hr.payroll_approver" },
  { email: "executives@ypfafrica.org", role: "hr.executive" },
  { email: "legal@ypfafrica.org", role: "hr.recruiter" },
  { email: "records.member@ypfafrica.org", role: "hr.auditor", until: inAYear },
  { email: "advisory.member@ypfafrica.org", role: "hr.access_admin" },

  // ── Studio ──
  { email: "media@ypfafrica.org", role: "studio.comms_lead" },
  { email: "graphics@ypfafrica.org", role: "studio.designer" },
  { email: "media.member@ypfafrica.org", role: "studio.contributor" },
  { email: "graphics.member@ypfafrica.org", role: "studio.reviewer" },
  { email: "legal.member@ypfafrica.org", role: "studio.safeguarding" },

  // ── Pulse ──
  { email: "technical@ypfafrica.org", role: "pulse.lead" },
  { email: "technical.member@ypfafrica.org", role: "pulse.analyst" },
  { email: "institutional.member@ypfafrica.org", role: "pulse.engineer" },
  { email: "programs.member@ypfafrica.org", role: "pulse.responder" },
];

/** Every seeded staff account clocks in and uses People self-service. */
const EMPLOYEES = [...new Set(ROLES.map((r) => r.email)), "member@ypfafrica.org"];

async function idFor(email: string): Promise<string> {
  const [row] = await dbClient.db.select({ id: Constituents.id }).from(Constituents).where(eq(Constituents.email, email));
  if (!row) throw new Error(`No account for ${email}. Run seed-test-users first.`);
  return row.id;
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("seed-test-roles is for local testing only");
  await dbClient.initialize();

  const [entity] = await dbClient.db.select({ id: LegalEntities.id }).from(LegalEntities).where(eq(LegalEntities.code, "GH"));
  if (!entity) throw new Error("No YPF Ghana entity. Run setup-finance-ledger first.");

  const granter: Actor = { type: "USER", constituentId: await idFor(GRANTER), email: GRANTER, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
  const all: Seed[] = [...ROLES, ...EMPLOYEES.map((email) => ({ email, role: "hr.employee" }))];

  let granted = 0;
  let kept = 0;
  for (const s of all) {
    const constituentId = await idFor(s.email);
    const [held] = await dbClient.db
      .select({ id: RoleAssignments.id })
      .from(RoleAssignments)
      .where(and(eq(RoleAssignments.constituentId, constituentId), eq(RoleAssignments.role, s.role), isNull(RoleAssignments.revokedAt)));
    if (held) {
      kept++;
      continue;
    }
    await assignRole(
      {
        constituentId,
        role: s.role,
        scope: s.entity ? { type: "entity", id: entity.id } : undefined,
        attributes: s.attributes,
        validUntil: s.until?.() ?? null,
        reason: REASON,
      },
      granter,
    );
    granted++;
    console.log(`  + ${s.role.padEnd(28)} ${s.email}`);
  }
  console.log(`\nDone. ${granted} granted, ${kept} already held.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`\n❌ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
