/**
 * The approval workflow engine against a real database: dual-control policy
 * activation, banded chains, SoD, approval limits, step-up, delegation,
 * invalidation on change, reject/return/cancel, tasks, escalation and
 * append-only decisions.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import {
  definePermission,
  defineRole,
  defineWorkflow,
  getWorkflow,
  notCreator,
  withinApprovalLimit,
  type Actor,
} from "@/modules/core/public";
import { RoleAssignments, WorkflowDecisions, WorkflowSteps, OutboxEvents } from "@/modules/core/db/schema";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { createDelegation } from "@/modules/core/workflow/delegations";
import {
  cancelApproval,
  decide,
  escalateOverdueSteps,
  listMyTasks,
  submitForApproval,
} from "@/modules/core/workflow/engine";

const DOC = "coretestwf.expense";
const PROJECT = randomUUID();
const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stale = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 20 * 60_000) });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Wf", lastName: label, email: `wf-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

async function grant(constituentId: string, role: string, scope: { type: string; id?: string } = { type: "global" }, attributes = {}) {
  await dbClient.db.insert(RoleAssignments).values({ constituentId, role, scopeType: scope.type, scopeId: scope.id ?? null, attributes });
}

function smallFacts(value: string, createdBy?: string) {
  return { amount: { value, currency: "GHS" }, scope: { type: "project" as const, id: PROJECT }, ...(createdBy ? { createdBy } : {}) };
}

describe("approval workflow engine", () => {
  let requester: Awaited<ReturnType<typeof person>>;
  let bh: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let both: Awaited<ReturnType<typeof person>>;
  let deputy: Awaited<ReturnType<typeof person>>;
  let adminA: Awaited<ReturnType<typeof person>>;
  let adminB: Awaited<ReturnType<typeof person>>;

  beforeAll(async () => {
    if (!getWorkflow(DOC)) {
      definePermission({ key: "coretestwf.expense.approve", module: "coretestwf", description: "BH", rules: [notCreator(), withinApprovalLimit()] });
      definePermission({ key: "coretestwf.expense.approve_fd", module: "coretestwf", description: "FD" });
      defineRole({ key: "coretestwf.budget_holder", module: "coretestwf", label: "BH", permissions: ["coretestwf.expense.approve"], scopeTypes: ["project"] });
      defineRole({ key: "coretestwf.fd", module: "coretestwf", label: "FD", permissions: ["coretestwf.expense.approve_fd"], scopeTypes: ["global"] });
      defineWorkflow({ docType: DOC, module: "coretestwf", label: "Test expense", resourceType: "expense" });
    }
    [requester, bh, fd, both, deputy, adminA, adminB] = await Promise.all(
      ["req", "bh", "fd", "both", "deputy", "adminA", "adminB"].map(person),
    );
    const limit = { approvalLimit: "50000", currency: "GHS" };
    await grant(bh.id, "coretestwf.budget_holder", { type: "project", id: PROJECT }, limit);
    await grant(fd.id, "coretestwf.fd");
    await grant(both.id, "coretestwf.budget_holder", { type: "project", id: PROJECT }, limit);
    await grant(both.id, "coretestwf.fd");
  });

  it("activating an approval policy needs a second person", async () => {
    const rules = {
      currency: "GHS",
      bands: [
        { upTo: "2000", steps: [{ name: "Budget holder", permission: "coretestwf.expense.approve" }] },
        {
          upTo: null,
          steps: [
            { name: "Budget holder", permission: "coretestwf.expense.approve" },
            { name: "Finance director", permission: "coretestwf.expense.approve_fd", scope: "global", requireStepUp: true, slaHours: 4 },
          ],
        },
      ],
    };
    await expect(createPolicyDraft({ docType: DOC, rules: { ...rules, bands: [{ upTo: null, steps: [{ name: "x", permission: "nope.nope.nope" }] }] } }, adminA.actor)).rejects.toThrow(/unknown permission/);

    const draft = await createPolicyDraft({ docType: DOC, rules, note: "v1 DoA" }, adminA.actor);
    expect(draft.status).toBe("DRAFT");
    await expect(activatePolicy(draft.id, adminA.actor)).rejects.toThrow(/different person/);
    const active = await activatePolicy(draft.id, adminB.actor);
    expect(active).toMatchObject({ status: "ACTIVE", activatedBy: adminB.id });
  });

  it("small amount: one budget-holder step; requester and wrong roles can't decide", async () => {
    const { instance, steps } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("1500.00"), actor: requester.actor });
    expect(steps.map((s) => s.name)).toEqual(["Budget holder"]);

    await expect(decide({ instanceId: instance.id, decision: "APPROVE", actor: requester.actor, auth: fresh() })).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await expect(decide({ instanceId: instance.id, decision: "APPROVE", actor: fd.actor, auth: fresh() })).rejects.toMatchObject({ code: "NO_GRANT" });

    const tasks = await listMyTasks(bh.actor);
    expect(tasks.some((t) => t.instance.id === instance.id)).toBe(true);
    expect((await listMyTasks(requester.actor)).some((t) => t.instance.id === instance.id)).toBe(false);

    const out = await decide({ instanceId: instance.id, decision: "APPROVE", comment: "ok", actor: bh.actor, auth: fresh() });
    expect(out.status).toBe("APPROVED");

    const events = await dbClient.db.select().from(OutboxEvents).where(eq(OutboxEvents.aggregateId, instance.id));
    expect(events.map((e) => e.eventType)).toEqual(expect.arrayContaining(["core.workflow.step_activated", "core.workflow.completed"]));
  });

  it("large amount: two steps, step-up on the FD step, and no one approves twice", async () => {
    const { instance, steps } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("25000"), actor: requester.actor });
    expect(steps.map((s) => s.status)).toEqual(["ACTIVE", "WAITING"]);

    const first = await decide({ instanceId: instance.id, decision: "APPROVE", actor: both.actor, auth: fresh() });
    expect(first.status).toBe("PENDING");
    expect(first.nextStep?.name).toBe("Finance director");
    expect(first.nextStep?.dueAt).not.toBeNull();

    await expect(decide({ instanceId: instance.id, decision: "APPROVE", actor: both.actor, auth: fresh() })).rejects.toMatchObject({ code: "SOD_PRIOR_STEP" });
    await expect(decide({ instanceId: instance.id, decision: "APPROVE", actor: fd.actor, auth: stale() })).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    const done = await decide({ instanceId: instance.id, decision: "APPROVE", actor: fd.actor, auth: fresh() });
    expect(done.status).toBe("APPROVED");
  });

  it("enforces the approver's limit", async () => {
    const { instance } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("60000"), actor: requester.actor });
    await expect(decide({ instanceId: instance.id, decision: "APPROVE", actor: bh.actor, auth: fresh() })).rejects.toMatchObject({ code: "OVER_APPROVAL_LIMIT" });
  });

  it("one pending request per item; edits after submission invalidate it", async () => {
    const resource = { id: randomUUID() };
    const { instance } = await submitForApproval({ docType: DOC, resource, facts: smallFacts("900"), actor: requester.actor });
    await expect(submitForApproval({ docType: DOC, resource, facts: smallFacts("900"), actor: requester.actor })).rejects.toMatchObject({ code: "ALREADY_PENDING" });

    const out = await decide({
      instanceId: instance.id,
      decision: "APPROVE",
      currentFacts: smallFacts("1900", requester.id), // amount edited after submission
      actor: bh.actor,
      auth: fresh(),
    });
    expect(out.status).toBe("INVALIDATED");
    // It can be resubmitted now.
    await submitForApproval({ docType: DOC, resource, facts: smallFacts("1900"), actor: requester.actor });
  });

  it("matching current facts are accepted", async () => {
    const { instance } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("100"), actor: requester.actor });
    const out = await decide({ instanceId: instance.id, decision: "APPROVE", currentFacts: smallFacts("100", requester.id), actor: bh.actor, auth: fresh() });
    expect(out.status).toBe("APPROVED");
  });

  it("reject and return need a reason and end the request; submitters can withdraw", async () => {
    const a = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("300"), actor: requester.actor });
    await expect(decide({ instanceId: a.instance.id, decision: "REJECT", actor: bh.actor, auth: fresh() })).rejects.toThrow(/reason/);
    const rejected = await decide({ instanceId: a.instance.id, decision: "REJECT", comment: "not in budget", actor: bh.actor, auth: fresh() });
    expect(rejected.status).toBe("REJECTED");
    await expect(decide({ instanceId: a.instance.id, decision: "APPROVE", actor: both.actor, auth: fresh() })).rejects.toMatchObject({ code: "NOT_PENDING" });

    const b = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("300"), actor: requester.actor });
    expect((await decide({ instanceId: b.instance.id, decision: "RETURN", comment: "attach receipt", actor: bh.actor, auth: fresh() })).status).toBe("RETURNED");

    const c = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("300"), actor: requester.actor });
    await expect(cancelApproval(c.instance.id, "mistake", bh.actor)).rejects.toThrow(/Only the person/);
    expect((await cancelApproval(c.instance.id, "raised by mistake", requester.actor)).status).toBe("CANCELLED");
  });

  it("delegates act on behalf of an absent approver", async () => {
    const { instance } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("30000"), actor: requester.actor });
    await decide({ instanceId: instance.id, decision: "APPROVE", actor: bh.actor, auth: fresh() });

    await expect(decide({ instanceId: instance.id, decision: "APPROVE", actor: deputy.actor, auth: fresh() })).rejects.toMatchObject({ code: "NO_GRANT" });
    await createDelegation(
      { delegateId: deputy.id, permission: "coretestwf.expense.approve_fd", validUntil: new Date(Date.now() + 7 * 86_400_000), reason: "annual leave" },
      fd.actor,
    );
    expect((await listMyTasks(deputy.actor)).find((t) => t.instance.id === instance.id)?.onBehalfOf).toBe(fd.id);

    const out = await decide({ instanceId: instance.id, decision: "APPROVE", actor: deputy.actor, auth: fresh() });
    expect(out).toMatchObject({ status: "APPROVED", onBehalfOf: fd.id });
  });

  it("escalates overdue steps", async () => {
    const { instance } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("40000"), actor: requester.actor });
    const next = await decide({ instanceId: instance.id, decision: "APPROVE", actor: bh.actor, auth: fresh() });
    await dbClient.db.update(WorkflowSteps).set({ dueAt: new Date(Date.now() - 60_000) }).where(eq(WorkflowSteps.id, next.nextStep!.id));
    expect(await escalateOverdueSteps()).toBeGreaterThanOrEqual(1);
    const [step] = await dbClient.db.select().from(WorkflowSteps).where(eq(WorkflowSteps.id, next.nextStep!.id));
    expect(step.escalatedAt).not.toBeNull();
  });

  it("decisions are append-only", async () => {
    const run = async (q: ReturnType<typeof sql>) => {
      try {
        await dbClient.db.execute(q);
        return "ok";
      } catch (e) {
        return (e as { cause?: { message?: string } }).cause?.message ?? String(e);
      }
    };
    expect(await run(sql`UPDATE core.workflow_decisions SET decision = 'APPROVE'`)).toMatch(/APPEND_ONLY/);
    expect(await run(sql`DELETE FROM core.workflow_decisions`)).toMatch(/APPEND_ONLY/);
    const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(WorkflowDecisions);
    expect(n).toBeGreaterThan(0);
  });

  it("serves my tasks over HTTP", async () => {
    const { instance } = await submitForApproval({ docType: DOC, resource: { id: randomUUID() }, facts: smallFacts("250"), actor: requester.actor });
    const cookie = `access_token=${encodeData(
      { id: randomUUID(), constituentId: bh.id, email: bh.email, fullName: "BH", roles: [], profiles: ["MEMBER"] },
      { expiresIn: "1h" },
    )}`;
    const res = await request(server).get("/api/v1/core/workflows/tasks").set("Cookie", cookie).expect(200);
    expect(res.body.data.some((t: { instanceId: string }) => t.instanceId === instance.id)).toBe(true);

    const detail = await request(server).get(`/api/v1/core/workflows/instances/${instance.id}`).set("Cookie", cookie).expect(200);
    expect(detail.body.data.steps).toHaveLength(1);
  });
});
