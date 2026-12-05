/**
 * What every Finance document shares, against a real database: withdrawing
 * (drafts and pending approval, in one transaction with the approval
 * request), why it was sent back or withdrawn, attachments on requests,
 * editing a draft budget with monthly phasing, the default General fund, and
 * how much of an approved request is still committed or already used.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments, WorkflowInstances } from "@/modules/core/db/schema";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_BUDGET_POLICY, DEFAULT_SPEND_REQUEST_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, Funds, Receipts, SpendRequestLines } from "@/modules/finance/db/schema";
import { createBudgetDraft, getBudget, updateBudgetDraft, submitBudget, decideBudget } from "@/modules/finance/services/budgets";
import { createSpendRequest, decideSpendRequest, getSpendRequest, listSpendRequests, submitSpendRequest, updateSpendRequest } from "@/modules/finance/services/spendRequests";
import { documentNotes, withdrawDocument } from "@/modules/finance/services/documents";
import { displayName } from "@/modules/finance/services/receipts";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { generateTestProject } from "../factories";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Doc", lastName: label, email: `doc-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

const cookieFor = (p: { id: string; email: string }) =>
  `access_token=${encodeData({ id: randomUUID(), constituentId: p.id, email: p.email, fullName: "T", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;

async function ensurePolicy(docType: string, rules: unknown, a: Actor, b: Actor) {
  const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${docType} AND status = 'ACTIVE'`);
  if (n > 0) return;
  const d = await createPolicyDraft({ docType, rules }, a);
  await activatePolicy(d.id, b);
}

describe("finance documents", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let projectId: string;
  let requester: Awaited<ReturnType<typeof person>>;
  let holder: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let ed: Awaited<ReturnType<typeof person>>;
  let accountant: Awaited<ReturnType<typeof person>>;

  const code = `D${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "Z")}`;
  const date = "2026-11-20";

  /** A file stored as if uploaded (skips image processing). */
  async function upload(by: { id: string }, purpose: "RECEIPT" | "ATTACHMENT", fileName = "quote.pdf") {
    const [r] = await dbClient.db
      .insert(Receipts)
      .values({ entityId: entity.id, uploadedBy: by.id, documentExternalId: `test/${randomUUID()}`, mimeType: "application/pdf", size: 100, sha256: randomUUID(), fileName, purpose })
      .returning();
    return r.id;
  }

  const line = (qty: string, unit: string, extra: Record<string, string> = {}) => ({ description: "Water filters", quantity: qty, unitCost: unit, accountId: acct["5100"], projectId, ...extra });

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: systemActor("t"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(eq(Funds.entityId, entity.id))).find((f) => f.code === "GEN")!.id;
    [{ id: projectId }] = await dbClient.db.insert(schema.Projects).values(generateTestProject()).returning();
    const [adminA, adminB] = await Promise.all([person("adminA"), person("adminB")]);
    [requester, holder, fd, ed, accountant] = await Promise.all(["req", "holder", "fd", "ed", "acct"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: holder.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "project", scopeId: projectId, attributes: { approvalLimit: "5000", currency: "GHS" } },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "global" },
      { constituentId: ed.id, role: FinanceRoles.EXECUTIVE_APPROVER, scopeType: "global" },
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
    ]);
    await ensurePolicy(FinanceWorkflows.SPEND_REQUEST, DEFAULT_SPEND_REQUEST_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.BUDGET, DEFAULT_BUDGET_POLICY, adminA.actor, adminB.actor);

    // An approved budget so requests can be approved.
    const b = await createBudgetDraft(entity.id, { year: 2026, name: "Budget", controlLevel: "HARD", lines: [{ accountId: acct["5100"], amount: "10000.00", fundId: gen, projectId }] }, accountant.actor);
    await submitBudget(b.id, accountant.actor);
    await decideBudget(b.id, "APPROVE", undefined, fd.actor, fresh());
    await decideBudget(b.id, "APPROVE", undefined, ed.actor, fresh());
  });

  it("budget drafts: name, control level, notes and monthly phasing can change; phasing must add up", async () => {
    const months = ["100.00", "100.00", "100.00", "100.00", "100.00", "100.00", "100.00", "100.00", "100.00", "100.00", "100.00", "100.00"];
    const d = await createBudgetDraft(entity.id, { year: 2026, name: "Revision", controlLevel: "HARD", copyFromApproved: true }, accountant.actor);
    await updateBudgetDraft(d.id, { name: "Revision 1", controlLevel: "SOFT", notes: " More filters ", lines: [{ accountId: acct["5100"], amount: "1200.00", fundId: gen, projectId, phasing: months }] }, accountant.actor);
    const got = await getBudget(d.id);
    expect(got).toMatchObject({ name: "Revision 1", controlLevel: "SOFT", notes: "More filters", total: "1200.00" });
    expect(got!.lines[0].phasing).toEqual(months);

    await expect(
      updateBudgetDraft(d.id, { lines: [{ accountId: acct["5100"], amount: "1300.00", fundId: gen, projectId, phasing: months }] }, accountant.actor),
    ).rejects.toMatchObject({ code: "INVALID_BUDGET", message: expect.stringContaining("add up to 1200.00, not 1300.00") });
    await expect(updateBudgetDraft(d.id, { lines: [{ accountId: acct["5100"], amount: "1200.00", fundId: gen, projectId, phasing: months.slice(1) }] }, accountant.actor)).rejects.toMatchObject({ code: "INVALID_BUDGET" });

    // Approved budgets stay locked.
    const approved = (await dbClient.db.execute<{ id: string }>(sql`SELECT id FROM fin.budgets WHERE entity_id = ${entity.id} AND status = 'APPROVED'`))[0];
    await expect(updateBudgetDraft(approved.id, { name: "Changed" }, accountant.actor)).rejects.toMatchObject({ code: "BUDGET_LOCKED" });
  });

  it("spending lines without a fund go to the General fund", async () => {
    const r = await createSpendRequest(entity.id, { title: "No fund named", purpose: "Default fund", requestDate: date, lines: [line("1", "10.00")] }, requester.actor);
    const [l] = await dbClient.db.select().from(SpendRequestLines).where(eq(SpendRequestLines.requestId, r.id));
    expect(l.fundId).toBe(gen);
  });

  it("attachments: only your own uploaded attachments, replaced as a set, only on drafts", async () => {
    const quote = await upload(requester, "ATTACHMENT", "C:\\Users\\me\\Quote 1.pdf");
    const receipt = await upload(requester, "RECEIPT");
    const someoneElses = await upload(holder, "ATTACHMENT");

    const r = await createSpendRequest(entity.id, { title: "With a quote", purpose: "Quote attached", requestDate: date, lines: [line("2", "50.00")], attachmentIds: [quote] }, requester.actor);
    expect((await getSpendRequest(r.id))!.attachments).toEqual([{ id: quote, fileName: "C:\\Users\\me\\Quote 1.pdf" }]);
    expect(displayName("C:\\Users\\me\\Quote 1.pdf")).toBe("Quote 1.pdf");

    const input = { title: "With a quote", purpose: "Quote attached", requestDate: date, lines: [line("2", "50.00")] };
    await expect(updateSpendRequest(r.id, { ...input, attachmentIds: [receipt] }, requester.actor)).rejects.toMatchObject({ code: "INVALID_ATTACHMENT" });
    await expect(updateSpendRequest(r.id, { ...input, attachmentIds: [someoneElses] }, requester.actor)).rejects.toMatchObject({ code: "INVALID_ATTACHMENT" });
    await expect(updateSpendRequest(r.id, { ...input, attachmentIds: Array.from({ length: 9 }, () => randomUUID()) }, requester.actor)).rejects.toMatchObject({ code: "TOO_MANY_ATTACHMENTS" });

    // Omitting attachmentIds keeps them; an empty list removes them.
    await updateSpendRequest(r.id, input, requester.actor);
    expect((await getSpendRequest(r.id))!.attachments).toHaveLength(1);
    await updateSpendRequest(r.id, { ...input, attachmentIds: [] }, requester.actor);
    expect((await getSpendRequest(r.id))!.attachments).toEqual([]);
  });

  it("withdrawing a pending request cancels the approval request with it; core's generic cancel refuses", async () => {
    const r = await createSpendRequest(entity.id, { title: "Changed my mind", purpose: "Will withdraw", requestDate: date, lines: [line("1", "20.00")] }, requester.actor);
    const { request: pending } = await submitSpendRequest(r.id, requester.actor);

    const cookie = cookieFor(requester);
    const res = await request(server).post(`/api/v1/core/workflows/instances/${pending.workflowInstanceId}/cancel`).set("Cookie", cookie).send({ reason: "not needed" }).expect(409);
    expect(res.body.code).toBe("WITHDRAW_IN_MODULE");

    await expect(withdrawDocument("finance.spend_request", r.id, entity.id, "Not needed now", holder.actor)).rejects.toMatchObject({ statusCode: 403 });
    await request(server)
      .post(`/api/v1/finance/documents/finance.spend_request/${r.id}/withdraw?entity=${code}`)
      .set("Cookie", cookie)
      .send({ reason: "Not needed now" })
      .expect(200);

    const [instance] = await dbClient.db.select().from(WorkflowInstances).where(eq(WorkflowInstances.id, pending.workflowInstanceId!));
    expect(instance.status).toBe("CANCELLED");
    const after = (await getSpendRequest(r.id))!;
    expect(after.status).toBe("CANCELLED");
    expect(after.cancelled).toMatchObject({ by: requester.id, comment: "Not needed now" });

    // Approvers no longer see it, and it can't be withdrawn twice.
    await expect(decideSpendRequest(r.id, "APPROVE", undefined, holder.actor, fresh())).rejects.toMatchObject({ statusCode: 409 });
    await expect(withdrawDocument("finance.spend_request", r.id, entity.id, "Again please", requester.actor)).rejects.toMatchObject({ code: "NOT_WITHDRAWABLE" });
  });

  it("a returned request shows the approver's comment until it's resubmitted", async () => {
    const r = await createSpendRequest(entity.id, { title: "Needs a quote", purpose: "Will be returned", requestDate: date, lines: [line("1", "30.00")] }, requester.actor);
    await submitSpendRequest(r.id, requester.actor);
    await decideSpendRequest(r.id, "RETURN", "Attach the supplier's quote", holder.actor, fresh());
    const back = (await getSpendRequest(r.id))!;
    expect(back.status).toBe("DRAFT");
    expect(back.returned).toMatchObject({ by: holder.id, comment: "Attach the supplier's quote" });
    expect(back.cancelled).toBeNull();

    await submitSpendRequest(r.id, requester.actor);
    expect(await documentNotes(FinanceWorkflows.SPEND_REQUEST, r.id, "PENDING_APPROVAL")).toEqual({ returned: null, cancelled: null });
  });

  it("approved requests report what's still committed and what's been used", async () => {
    const r = await createSpendRequest(entity.id, { title: "Filters", purpose: "Approved", requestDate: date, lines: [line("4", "100.00")] }, requester.actor);
    await submitSpendRequest(r.id, requester.actor);
    await decideSpendRequest(r.id, "APPROVE", undefined, holder.actor, fresh());
    expect(await getSpendRequest(r.id)).toMatchObject({ status: "APPROVED", total: "400.00", committed: "400.00", consumed: "0.00" });

    // A claim or bill drawing 150 from it.
    await dbClient.db.execute(sql`UPDATE fin.commitments SET consumed = 150 WHERE source_type = 'finance.spend_request_line' AND source_id IN (SELECT id FROM fin.spend_request_lines WHERE request_id = ${r.id})`);
    expect(await getSpendRequest(r.id)).toMatchObject({ committed: "250.00", consumed: "150.00" });
    const listed = (await listSpendRequests({ entityId: entity.id, requestedBy: requester.id })).find((x) => x.id === r.id)!;
    expect(listed).toMatchObject({ committed: "250.00", consumed: "150.00" });
  });

  it("serves projects and refuses unknown document types", async () => {
    const cookie = cookieFor(requester);
    const projects = await request(server).get(`/api/v1/finance/projects?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(projects.body.data.find((p: { id: string }) => p.id === projectId)).toMatchObject({ id: projectId, name: expect.any(String), active: expect.any(Boolean) });
    await request(server).post(`/api/v1/finance/documents/finance.nope/${randomUUID()}/withdraw?entity=${code}`).set("Cookie", cookie).send({ reason: "whatever it is" }).expect(400);
  });
});
