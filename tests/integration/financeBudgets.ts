/**
 * Budgets and spend requests against a real database: budget approval and
 * versions, locked approved budgets, availability (budget − actual −
 * committed), hard vs soft control, the DoA chain with budget-holder limits,
 * re-check at final approval, restricted funds, closing, invalidation and the API.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_BUDGET_POLICY, DEFAULT_SPEND_REQUEST_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, Budgets, Commitments, Funds } from "@/modules/finance/db/schema";
import { createBudgetDraft, decideBudget, budgetVsActual, submitBudget, replaceBudgetLines } from "@/modules/finance/services/budgets";
import {
  closeSpendRequest,
  createSpendRequest,
  decideSpendRequest,
  submitSpendRequest,
} from "@/modules/finance/services/spendRequests";
import { createDraft, decideJournal, submitDraft } from "@/modules/finance/services/journals";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { generateTestProject } from "../factories";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Bud", lastName: label, email: `bud-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

async function ensurePolicy(docType: string, rules: unknown, a: Actor, b: Actor) {
  const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${docType} AND status = 'ACTIVE'`);
  if (n > 0) return;
  const d = await createPolicyDraft({ docType, rules }, a);
  await activatePolicy(d.id, b);
}

describe("budgets and spend requests", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let proj: string;
  let projectId: string;
  let requester: Awaited<ReturnType<typeof person>>;
  let holder: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let ed: Awaited<ReturnType<typeof person>>;
  let accountant: Awaited<ReturnType<typeof person>>;

  const code = `B${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "Y")}`;
  const date = "2026-11-19";

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: systemActor("t"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    const funds = await dbClient.db.select().from(Funds).where(eq(Funds.entityId, entity.id));
    gen = funds.find((f) => f.code === "GEN")!.id;
    proj = funds.find((f) => f.code === "PROJ")!.id;
    [{ id: projectId }] = await dbClient.db.insert(schema.Projects).values(generateTestProject()).returning();

    const [adminA, adminB] = await Promise.all([person("adminA"), person("adminB")]);
    [requester, holder, fd, ed, accountant] = await Promise.all(["req", "holder", "fd", "ed", "acct"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: holder.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "project", scopeId: projectId, attributes: { approvalLimit: "5000", currency: "GHS" } },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "entity", scopeId: entity.id },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "global" },
      { constituentId: ed.id, role: FinanceRoles.EXECUTIVE_APPROVER, scopeType: "global" },
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
    ]);
    await ensurePolicy(FinanceWorkflows.SPEND_REQUEST, DEFAULT_SPEND_REQUEST_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.BUDGET, DEFAULT_BUDGET_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.MANUAL_JOURNAL, { currency: "GHS", bands: [{ upTo: null, steps: [{ name: "FD", permission: "finance.journal.approve", scope: "resource" }] }] }, adminA.actor, adminB.actor);
  });

  const projectLine = (qty: string, unit: string) => ({ description: "Water filters", quantity: qty, unitCost: unit, accountId: acct["5100"], fundId: gen, projectId });

  let budgetId: string;

  it("budget: draft → FD review → ED approval; approved budgets are locked", async () => {
    const draft = await createBudgetDraft(
      entity.id,
      {
        year: 2026,
        name: "2026 operating budget",
        controlLevel: "HARD",
        lines: [
          { accountId: acct["5100"], amount: "10000.00", fundId: gen, projectId },
          { accountId: acct["6200"], amount: "24000.00", fundId: gen },
        ],
      },
      accountant.actor,
    );
    expect(draft.version).toBe(1);
    await expect(createBudgetDraft(entity.id, { year: 2026, name: "bad", controlLevel: "HARD", lines: [{ accountId: acct["4100"], amount: "1" }] }, accountant.actor)).rejects.toMatchObject({ code: "INVALID_BUDGET" });

    await submitBudget(draft.id, accountant.actor);
    await expect(decideBudget(draft.id, "APPROVE", undefined, accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    expect((await decideBudget(draft.id, "APPROVE", "reviewed", fd.actor, fresh())).outcome).toBe("PENDING");
    const done = await decideBudget(draft.id, "APPROVE", "approved", ed.actor, fresh());
    expect(done).toMatchObject({ outcome: "APPROVED", budget: { status: "APPROVED" } });
    budgetId = draft.id;

    await expect(replaceBudgetLines(budgetId, [], accountant.actor)).rejects.toMatchObject({ code: "BUDGET_LOCKED" });
    const msg = await dbClient.db.execute(sql`DELETE FROM fin.budget_lines WHERE budget_id = ${budgetId}`).then(() => "ok", (e) => e.cause?.message as string);
    expect(msg).toMatch(/BUDGET_LOCKED/);
  });

  let firstId: string;

  it("within budget and within the holder's limit: one step, then the budget is committed", async () => {
    const r = await createSpendRequest(entity.id, { title: "Filters for Clean Water", purpose: "Phase 1 purchase", requestDate: date, lines: [projectLine("15", "100.00")] }, requester.actor);
    const { request: pending, availability } = await submitSpendRequest(r.id, requester.actor);
    expect(pending).toMatchObject({ status: "PENDING_APPROVAL", overBudget: false });
    expect(pending.number).toBe(`SR-${code}-2026-000001`);
    expect(availability.groups[0]).toMatchObject({ budget: "10000.00", available: "10000.00", requested: "1500.00", remainingAfter: "8500.00", ok: true });

    await expect(decideSpendRequest(r.id, "APPROVE", undefined, requester.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    const out = await decideSpendRequest(r.id, "APPROVE", "go ahead", holder.actor, fresh());
    expect(out).toMatchObject({ outcome: "APPROVED", request: { status: "APPROVED" } });
    firstId = r.id;

    const bva = await budgetVsActual(entity.id, 2026);
    const line = bva.lines.find((l) => l.accountCode === "5100")!;
    expect(line).toMatchObject({ budget: "10000.00", actual: "0.00", committed: "1500.00", available: "8500.00", usedPercent: 15 });
  });

  it("hard control refuses requests over the line, and unbudgeted spending", async () => {
    const big = await createSpendRequest(entity.id, { title: "Too much", purpose: "x", requestDate: date, lines: [projectLine("86", "100.00")] }, requester.actor);
    await expect(submitSpendRequest(big.id, requester.actor)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    const unbudgeted = await createSpendRequest(entity.id, { title: "Fundraiser", purpose: "x", requestDate: date, lines: [{ description: "Flyers", quantity: "1", unitCost: "50.00", accountId: acct["7100"], fundId: gen }] }, requester.actor);
    await expect(submitSpendRequest(unbudgeted.id, requester.actor)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("actual spending counts too: posted journals reduce what's available", async () => {
    const je = await createDraft({ entityId: entity.id, postingDate: "2026-11-05", memo: "Filters bought earlier", lines: [{ accountId: acct["5100"], debit: "1500.00", fundId: gen, projectId }, { accountId: acct["1110"], credit: "1500.00" }] }, accountant.actor);
    await submitDraft(je.id, accountant.actor);
    await decideJournal(je.id, "APPROVE", undefined, fd.actor, fresh());
    const bva = await budgetVsActual(entity.id, 2026);
    expect(bva.lines.find((l) => l.accountCode === "5100")).toMatchObject({ actual: "1500.00", committed: "1500.00", available: "7000.00" });
  });

  it("re-checks at final approval: the second of two competing requests is refused", async () => {
    const a = await createSpendRequest(entity.id, { title: "A", purpose: "x", requestDate: date, lines: [projectLine("40", "100.00")] }, requester.actor);
    const b = await createSpendRequest(entity.id, { title: "B", purpose: "x", requestDate: date, lines: [projectLine("40", "100.00")] }, requester.actor);
    await submitSpendRequest(a.id, requester.actor); // 4000 ≤ 7000 available
    await submitSpendRequest(b.id, requester.actor); // also passes, nothing committed yet
    // Each is over 2,000, so both need the holder and then the FD.
    await decideSpendRequest(a.id, "APPROVE", undefined, holder.actor, fresh());
    await decideSpendRequest(a.id, "APPROVE", undefined, fd.actor, fresh()); // commits 4000 → 3000 left
    await decideSpendRequest(b.id, "APPROVE", undefined, holder.actor, fresh());
    await expect(decideSpendRequest(b.id, "APPROVE", undefined, fd.actor, fresh())).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("donor-restricted funds can't be overspent", async () => {
    const restricted = await createSpendRequest(entity.id, { title: "From gifts", purpose: "x", requestDate: date, lines: [{ ...projectLine("1", "100.00"), fundId: proj }] }, requester.actor);
    // The PROJ fund has received nothing yet, so nothing can be spent from it.
    await expect(submitSpendRequest(restricted.id, requester.actor)).rejects.toMatchObject({ code: "FUND_EXCEEDED" });
  });

  it("closing a request releases what's left of its commitment", async () => {
    await closeSpendRequest(firstId, "work finished under budget", requester.actor);
    const open = await dbClient.db.select().from(Commitments).where(and(eq(Commitments.entityId, entity.id), eq(Commitments.status, "OPEN")));
    expect(open.map((c) => c.amount)).toEqual(["4000.0000"]); // only request A remains
  });

  it("soft control allows over-budget requests with an extra Finance Director step", async () => {
    const v2 = await createBudgetDraft(entity.id, { year: 2026, name: "2026 revised", controlLevel: "SOFT", copyFromApproved: true }, accountant.actor);
    expect(v2.version).toBe(2);
    await submitBudget(v2.id, accountant.actor);
    await decideBudget(v2.id, "APPROVE", undefined, fd.actor, fresh());
    await decideBudget(v2.id, "APPROVE", undefined, ed.actor, fresh());
    const [v1] = await dbClient.db.select().from(Budgets).where(eq(Budgets.id, budgetId));
    expect(v1.status).toBe("SUPERSEDED");

    const r = await createSpendRequest(entity.id, { title: "Small overrun", purpose: "x", requestDate: date, lines: [{ description: "Flyers", quantity: "1", unitCost: "50.00", accountId: acct["7100"], fundId: gen }] }, requester.actor);
    const { request: pending, availability } = await submitSpendRequest(r.id, requester.actor);
    expect(availability.overBudget).toBe(true);
    expect(pending.overBudget).toBe(true);
    // No project, so the budget-holder step is at entity scope: the FD role doesn't hold finance.spend.approve,
    // so grant an entity-level budget holder for this check.
    await dbClient.db.insert(RoleAssignments).values({ constituentId: holder.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "entity", scopeId: entity.id, attributes: { approvalLimit: "5000", currency: "GHS" } });
    expect((await decideSpendRequest(r.id, "APPROVE", undefined, holder.actor, fresh())).outcome).toBe("PENDING");
    expect((await decideSpendRequest(r.id, "APPROVE", undefined, fd.actor, fresh())).outcome).toBe("APPROVED");
  });

  it("serves spend requests and budget-vs-actual over HTTP", async () => {
    const plain = `access_token=${encodeData({ id: randomUUID(), constituentId: requester.id, email: requester.email, fullName: "R", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
    const check = await request(server)
      .post(`/api/v1/finance/spend-requests/check?entity=${code}`)
      .set("Cookie", plain)
      .send({ requestDate: date, lines: [projectLine("1", "10.00")] })
      .expect(200);
    expect(check.body.data.groups[0].budgeted).toBe(true);

    const created = await request(server)
      .post(`/api/v1/finance/spend-requests?entity=${code}`)
      .set("Cookie", plain)
      .set("Idempotency-Key", `sr-${randomUUID()}`)
      .send({ title: "Projector hire", purpose: "Training day", requestDate: date, lines: [projectLine("1", "10.00")] })
      .expect(201);
    expect(created.body.data).toMatchObject({ status: "DRAFT", total: "10.00" });

    const mine = await request(server).get(`/api/v1/finance/spend-requests?entity=${code}`).set("Cookie", plain).expect(200);
    expect(mine.body.data.every((r: { requestedBy: string }) => r.requestedBy === requester.id)).toBe(true);

    // Someone else can't open it.
    const other = await person("other");
    const otherCookie = `access_token=${encodeData({ id: randomUUID(), constituentId: other.id, email: other.email, fullName: "O", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
    await request(server).get(`/api/v1/finance/spend-requests/${created.body.data.id}?entity=${code}`).set("Cookie", otherCookie).expect(404);

    const s = await createSession({ constituentId: fd.id, userId: randomUUID() });
    await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
    const fdCookie = `access_token=${encodeData({ id: randomUUID(), constituentId: fd.id, email: fd.email, fullName: "FD", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    const bva = await request(server).get(`/api/v1/finance/reports/budget-vs-actual?entity=${code}&year=2026`).set("Cookie", fdCookie).expect(200);
    expect(bva.body.data.budget.version).toBe(2);
  });
});
