/**
 * Routes shared by every Finance document, and reference data the forms need.
 *
 *   POST /documents/:docType/:id/withdraw   the author takes back a draft or a
 *                                           document waiting for approval
 *   GET  /accounts/spending                 accounts anyone may ask to spend against
 *   GET  /projects                          programmes spending can be tagged to (from the UMS)
 *   GET  /people                            names of the people Finance screens show
 */
import { Router } from "express";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Accounts } from "../../db/schema";
import { z } from "zod";
import dbClient from "@/configs/db";
import { Projects } from "@/db/schema/activities";
import { Constituents } from "@/db/schema/core";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { actorFromRequest, requestContextFrom } from "@/modules/core/public";
import { FINANCE_DOC_TYPES, withdrawDocument, type FinanceDocType } from "../../services/documents";
import { entityOf, ok, wrap } from "./http";

const documentsRouter = Router();

documentsRouter.post(
  "/documents/:docType/:id/withdraw",
  validateParams(z.object({ docType: z.enum(FINANCE_DOC_TYPES as [FinanceDocType, ...FinanceDocType[]]), id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5, "Say why you're withdrawing it (a few words)").max(500) })),
  wrap(async (req, res) => {
    const p = req.Params as { docType: FinanceDocType; id: string };
    const entity = await entityOf(req);
    const out = await withdrawDocument(p.docType, p.id, entity.id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req));
    ok(res, out, 200, "Withdrawn");
  }),
);

/**
 * Accounts money can be asked for or claimed against (active, postable
 * expense and asset accounts): codes and names only, no balances. Anyone
 * signed in may read them, since anyone can ask to spend or claim.
 */
documentsRouter.get(
  "/accounts/spending",
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const rows = await dbClient.db
      .select({ id: Accounts.id, code: Accounts.code, name: Accounts.name, type: Accounts.type, normalBalance: Accounts.normalBalance, isCash: Accounts.isCash, isControl: Accounts.isControl, active: Accounts.active, postable: Accounts.postable })
      .from(Accounts)
      .where(and(eq(Accounts.entityId, entity.id), eq(Accounts.active, true), eq(Accounts.postable, true), eq(Accounts.isControl, false), inArray(Accounts.type, ["EXPENSE", "ASSET"]), eq(Accounts.isCash, false)))
      .orderBy(asc(Accounts.code));
    ok(res, rows);
  }),
);

/**
 * Programmes (UMS projects) that spending can be tagged to. Any signed-in
 * person may read them: everyone can ask to spend. Projects are created and
 * run in the UMS, not here.
 */
documentsRouter.get(
  "/projects",
  wrap(async (_req, res) => {
    const rows = await dbClient.db
      .select({ id: Projects.id, title: Projects.title, abstract: Projects.abstract, status: Projects.status, budget: Projects.budget, committeeId: Projects.committeeId, chapterId: Projects.chapterId })
      .from(Projects)
      .orderBy(asc(Projects.title));
    ok(
      res,
      rows.map((p) => ({
        id: p.id,
        name: p.title,
        description: p.abstract,
        active: p.status === "UPCOMING" || p.status === "ONGOING",
        status: p.status,
        budget: p.budget,
        committeeId: p.committeeId,
        chapterId: p.chapterId,
      })),
    );
  }),
);

/**
 * Names of the people the Finance screens show: everyone holding a Finance
 * role, and everyone who raised, holds or looks after something in this
 * entity's books. Names and work emails only (emails just for role holders).
 */
documentsRouter.get(
  "/people",
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const e = entity.id;
    const rows = await dbClient.db.execute<{ id: string; role_holder: boolean }>(sql`
      select id, bool_or(role_holder) as role_holder from (
        select constituent_id as id, true as role_holder from core.role_assignments
          where role like 'finance.%' and revoked_at is null and valid_from <= now() and (valid_until is null or valid_until > now())
        union all select requested_by, false from fin.spend_requests where entity_id = ${e}
        union all select claimant_id, false from fin.expense_claims where entity_id = ${e}
        union all select holder_id, false from fin.cash_advances where entity_id = ${e}
        union all select custodian_id, false from fin.petty_cash_funds where entity_id = ${e}
        union all select created_by, false from fin.budgets where entity_id = ${e} and created_by is not null
        union all select created_by, false from fin.bills where entity_id = ${e} and created_by is not null
        union all select created_by, false from fin.payment_vouchers where entity_id = ${e} and created_by is not null
        union all select created_by, false from fin.journal_entries where entity_id = ${e} and created_by is not null
      ) x where id is not null group by id`);
    const me = req.User!.constituentId;
    const roleHolder = new Map(rows.map((r) => [r.id, r.role_holder]));
    if (!roleHolder.has(me)) roleHolder.set(me, false);
    const people = await dbClient.db
      .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName, email: Constituents.email, orgEmail: Constituents.orgEmail })
      .from(Constituents)
      .where(inArray(Constituents.id, [...roleHolder.keys()]));
    ok(
      res,
      people
        .map((p) => ({ id: p.id, name: `${p.preferredName || p.firstName} ${p.lastName}`.trim(), email: roleHolder.get(p.id) || p.id === me ? (p.orgEmail ?? p.email) : null, financeRole: !!roleHolder.get(p.id) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
  }),
);

export default documentsRouter;
