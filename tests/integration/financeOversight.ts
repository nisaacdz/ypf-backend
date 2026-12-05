/**
 * Oversight: the board sees what Finance did (from the audit trail), flagged
 * for review; asks about it; Finance (the Director, or whoever did it)
 * answers; the board marks it reviewed. Notes can't be edited afterwards.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { systemActor, type Actor } from "@/modules/core/public";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { getOrgSettings, updateOrgSettings } from "@/modules/finance/services/orgSettings";
import { listNotifications } from "@/modules/finance/services/notifications";
import { answerQuery, oversightItems, oversightSummary, queryItem, reviewItem } from "@/modules/finance/services/oversight";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });

async function person(label: string) {
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Ov", lastName: label, email: `ov-${label}-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
  return { id: c.id, actor: { type: "USER", constituentId: c.id } as Actor };
}

describe("oversight", () => {
  let entity: EntityRow;
  let director: Awaited<ReturnType<typeof person>>;
  let board: Awaited<ReturnType<typeof person>>;
  let accountant: Awaited<ReturnType<typeof person>>;
  const code = `O${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "D")}`;

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: systemActor("test"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    [director, board, accountant] = await Promise.all([person("director"), person("board"), person("accountant")]);
  });

  it("a policy change is flagged; the board asks, the Director answers, the board marks it reviewed", async () => {
    const s = await getOrgSettings(entity.id);
    await updateOrgSettings(entity.id, "claims", { ...s.claims, maxAgeDays: 60 }, "Receipts go missing after two months", director.actor, fresh());

    const item = (await oversightItems(entity.id)).find((i) => i.actor === director.id && i.action === "ledger.setting_changed");
    expect(item).toMatchObject({ title: "Policy changed: expense claim rules", category: "controls", risk: "high", status: "TO_REVIEW", reason: "Receipts go missing after two months", href: "/settings" });

    await expect(queryItem(entity.id, item!.id, "why", board.actor)).rejects.toMatchObject({ statusCode: 422 });
    await queryItem(entity.id, item!.id, "Was this agreed by the board?", board.actor);
    expect((await oversightItems(entity.id)).find((i) => i.id === item!.id)?.status).toBe("QUERIED");
    await expect(reviewItem(entity.id, item!.id, "", board.actor)).rejects.toMatchObject({ statusCode: 409 });

    // The Director is told; someone else who didn't do it can't answer.
    expect((await listNotifications(entity.id, director.actor, { approvesBudgetMoves: true })).some((n) => n.title === "Question from Ov board" && n.body?.includes("Was this agreed"))).toBe(true);
    await expect(answerQuery(entity.id, item!.id, "Yes, at the July meeting", accountant.actor, { isDirector: false })).rejects.toMatchObject({ statusCode: 403 });
    await answerQuery(entity.id, item!.id, "Yes, resolution 2026/07", director.actor, { isDirector: true });
    await expect(answerQuery(entity.id, item!.id, "Again, yes it was", director.actor, { isDirector: true })).rejects.toMatchObject({ statusCode: 409 });
    expect((await listNotifications(entity.id, board.actor, { approvesBudgetMoves: false })).some((n) => n.title === "Finance answered your question")).toBe(true);

    await reviewItem(entity.id, item!.id, "Fine", board.actor);
    const done = (await oversightItems(entity.id)).find((i) => i.id === item!.id)!;
    expect(done).toMatchObject({ status: "REVIEWED", reviewedBy: board.id });
    expect(done.thread.map((t) => t.kind)).toEqual(["QUERY", "ANSWER", "REVIEWED"]);

    // The record of what was asked and said can't be changed.
    await expect(dbClient.db.execute(sql`UPDATE fin.oversight_notes SET text = 'edited' WHERE audit_event_id = ${item!.id}`)).rejects.toThrow();
    await expect(dbClient.db.execute(sql`DELETE FROM fin.oversight_notes WHERE audit_event_id = ${item!.id}`)).rejects.toThrow();
  });

  it("summary: the picture on one screen", async () => {
    const s = await oversightSummary(entity.id);
    expect(s).toMatchObject({ cash: "0.00", owed: "0.00", payoutsFrozen: false, auditChainIntact: true, lastReconciliation: [] });
    expect(typeof s.waitingApproval).toBe("number");
    expect(typeof s.toReview).toBe("number");
  });
});

describe("oversight links", () => {
  it("each kind of record opens its Finance page", async () => {
    const { linkFor } = await import("@/modules/finance/services/oversight");
    const id = "0e489137-ec63-4bc2-b3ac-8cf02c4d9860";
    const ev = (resourceType: string, action = "x.y", resourceId = id) => ({ resourceType, resourceId, action }) as Parameters<typeof linkFor>[0];
    expect(linkFor(ev("payment_batch", "payment_batch.released"), undefined, null)).toBe(`/payments/batches/${id}`);
    expect(linkFor(ev("journal_entry", "journal.reversed"), undefined, null)).toBe(`/ledger/journals/${id}`);
    expect(linkFor(ev("vendor_payment_method", "vendor.payment_details_approved"), undefined, id)).toBe(`/suppliers?open=${id}`);
    expect(linkFor(ev("workflow_instance", "workflow.approved"), { docType: "finance.expense_claim", resourceId: id }, null)).toBe(`/claims/${id}`);
    expect(linkFor(ev("fiscal_period", "period.hard_closed"), undefined, null)).toBe("/ledger/periods");
    expect(linkFor(ev("role_assignment", "role.assigned"), undefined, null)).toBe("/settings?tab=people");
    expect(linkFor(ev("something_new"), undefined, null)).toBeNull();
  });
});
