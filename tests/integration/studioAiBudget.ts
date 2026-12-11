/**
 * YPF Studio AI budget: who changes it (fresh step-up, reason, audit), each person's use, the spend guard other
 * areas call, usage written in the caller's transaction, prices, and the monthly report to Finance.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { OutboxEvents } from "@/modules/core/db/schema";
import { StudioAiBudgets, StudioAiPrices, StudioAiUsage } from "@/modules/studio/db/schema";
import { guardAiSpend, recordAiSpend } from "@/modules/studio/services/aiSpend";
import { monthOf } from "@/modules/studio/services/ai/budget";
import { publishMonthlySpend } from "@/modules/studio/services/ai/report";
import { type P, aiWorld, api, uuidOf } from "../studioAiWorld";
import { setMfaAge } from "../studioHelpers";

describe("Studio AI budget", () => {
  const w = aiWorld();
  const { usageRows, audit } = w;
  let lead: P, designer: P, other: P, auditor: P, member: P;
  beforeAll(() => {
    ({ lead, designer, other, auditor, member } = w.who());
  });

  // ─── Budget ───────────────────────────────────────────────────────────────

  it("only the comms lead changes the budget, with a fresh step-up, a reason and an audit record", async () => {
    const body = { cap: "500.00", perUser: "100.00", reason: "Summit month: more video work" };
    await api(designer).put("/ai/budget", body).expect(403);
    await api(auditor).put("/ai/budget", body).expect(403);
    await api(member).put("/ai/budget", body).expect(403);

    await setMfaAge(lead.sid, 10 * 60_000);
    const stale = await api(lead).put("/ai/budget", body).expect(403);
    expect(stale.body.code).toBe("STEP_UP_REQUIRED");
    await setMfaAge(lead.sid, 0);

    await api(lead).put("/ai/budget", { ...body, reason: "no" }).expect(422);
    await api(lead).put("/ai/budget", { ...body, cap: "abc" }).expect(400);
    const over = await api(lead).put("/ai/budget", { ...body, perUser: "600.00" }).expect(422);
    expect(over.body.message).toMatch(/per-person/);
    await api(lead).put("/ai/budget", { ...body, prices: { "studio.nope": "1.00" } }).expect(422);

    await api(lead).put("/ai/budget", body).expect(200);
    const [row] = await dbClient.db.select().from(StudioAiBudgets).where(eq(StudioAiBudgets.month, monthOf()));
    expect(row).toMatchObject({ capGhs: "500.00", perUserCapGhs: "100.00", raisedBy: lead.id });
    const events = (await audit("ai_budget.changed")).filter((e) => e.actorId === lead.id);
    expect(events).toHaveLength(1);
    expect(events[0].reason).toBe(body.reason);
    expect(events[0].after).toMatchObject({ cap: "500.00", perUser: "100.00" });
  });

  it("shows each person their own use, and oversight everyone's", async () => {
    await recordAiSpend({ userId: designer.id, featureKey: "studio.remove_bg", subject: "Cutout" });
    await recordAiSpend({ userId: other.id, featureKey: "studio.captions", subject: "Captions" });
    const mine = (await api(designer).get("/ai/usage").expect(200)).body.data;
    expect(mine.budget).toMatchObject({ month: monthOf(), cap: "500.00", perUser: "100.00" });
    expect(mine.mine).toBe("0.60");
    expect(mine.myLimit).toBe("100.00");
    expect(mine.people).toEqual([]);
    expect(mine.byUser).toEqual([]);
    expect(mine.recent.every((r: { userId: string }) => r.userId === designer.id)).toBe(true);
    expect(mine.defaults["studio.remove_bg"]).toBe("0.60");

    const all = (await api(lead).get("/ai/usage").expect(200)).body.data;
    expect(all.people.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining([lead.id, designer.id, other.id]));
    expect(all.recent.map((r: { userId: string }) => r.userId)).toEqual(expect.arrayContaining([designer.id, other.id]));
    expect(all.byFeature.find((f: { feature: string }) => f.feature === "studio.remove_bg").cost).toBeGreaterThanOrEqual(0.6);

    const aud = (await api(auditor).get("/ai/usage").expect(200)).body.data;
    expect(aud.people.length).toBeGreaterThan(0);
    await api(member).get("/ai/usage").expect(403);
  });

  it("refuses an action that would pass the person's limit or YPF's, and only charges what ran", async () => {
    const before = (await usageRows(other.id)).length;
    // A personal limit just under one more cutout (she has 0.15 already).
    await api(lead).put(`/ai/people/${other.id}/limit`, { limit: "0.50", reason: "Trial: tight limit" }).expect(200);
    await expect(guardAiSpend({ userId: other.id, featureKey: "studio.remove_bg" })).rejects.toMatchObject({ statusCode: 402, code: "AI_BUDGET_EXCEEDED" });
    expect(await guardAiSpend({ userId: other.id, featureKey: "studio.search" })).toEqual({ priceGhs: "0.02" });
    expect((await usageRows(other.id)).length).toBe(before);
    expect((await api(other).get("/ai/usage")).body.data.myLimit).toBe("0.50");
    const personAudit = (await audit("ai_person_limit.changed")).filter((e) => e.resourceId === other.id);
    expect(personAudit).toHaveLength(1);

    // Back to the standard limit.
    await api(lead).put(`/ai/people/${other.id}/limit`, { limit: null, reason: "Trial over" }).expect(200);
    expect((await api(other).get("/ai/usage")).body.data.myLimit).toBe("100.00");
    await api(designer).put(`/ai/people/${other.id}/limit`, { limit: "9.00", reason: "Not allowed" }).expect(403);
    await api(lead).put(`/ai/people/${other.id}/limit`, { limit: "x", reason: "Bad amount" }).expect(400);
    await api(lead).put(`/ai/people/${uuidOf()}/limit`, { limit: "5.00", reason: "Nobody here" }).expect(404);

    // YPF's own limit: set it to what has been spent plus 0.30, then a 0.60 action is refused.
    const spent = Number((await api(lead).get("/ai/usage")).body.data.spent);
    const cap = (spent + 0.3).toFixed(2);
    await api(lead).put("/ai/budget", { cap, perUser: "0.30", reason: "Squeeze for the test" }).expect(200);
    const e = await guardAiSpend({ userId: designer.id, featureKey: "studio.remove_bg" }).catch((x) => x);
    expect(e).toMatchObject({ statusCode: 402, code: "AI_BUDGET_EXCEEDED" });
    await api(lead).put("/ai/budget", { cap: "500.00", perUser: "100.00", reason: "Back to normal" }).expect(200);
    await expect(guardAiSpend({ userId: designer.id, featureKey: "studio.remove_bg", units: 2 })).resolves.toEqual({ priceGhs: "1.20" });
  });

  it("writes usage in the caller's transaction: a rolled-back save leaves no charge", async () => {
    const before = (await usageRows(designer.id)).length;
    await expect(
      dbClient.db.transaction(async (tx) => {
        await recordAiSpend({ userId: designer.id, featureKey: "studio.enhance", refKind: "asset", refId: "a1", db: tx });
        throw new Error("save failed");
      }),
    ).rejects.toThrow("save failed");
    expect((await usageRows(designer.id)).length).toBe(before);
    await recordAiSpend({ userId: designer.id, featureKey: "studio.enhance", units: 2, refKind: "asset", refId: "a1" });
    const rows = await usageRows(designer.id);
    const last = rows.find((r) => r.featureKey === "studio.enhance");
    expect(last).toMatchObject({ costGhs: "0.60", refKind: "asset", refId: "a1", month: monthOf() });
    await expect(guardAiSpend({ userId: designer.id, featureKey: "studio.enhance", units: 0 })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("prices: the comms lead sets them, the new price is charged, defaults come back, history is kept", async () => {
    const list = (await api(designer).get("/ai/prices").expect(200)).body.data;
    expect(list["studio.captions"]).toBe("0.15");
    await api(designer).put("/ai/prices", { prices: { "studio.captions": "0.50" }, reason: "Nope nope" }).expect(403);
    await api(lead).put("/ai/prices", { prices: { "studio.captions": "-1" }, reason: "Bad price here" }).expect(422);
    const out = await api(lead).put("/ai/prices", { prices: { "studio.captions": "0.50", "studio.tts": "0.25" }, reason: "Provider raised its price" }).expect(200);
    expect(out.body.data["studio.captions"]).toBe("0.50");
    expect(await guardAiSpend({ userId: designer.id, featureKey: "studio.captions" })).toEqual({ priceGhs: "0.50" });
    expect((await api(designer).get("/ai/usage")).body.data.budget.prices).toEqual({ "studio.captions": "0.50" });
    // Leaving a price out puts it back to the default (a new row, the old one stays as history).
    await api(lead).put("/ai/prices", { prices: {}, reason: "Back to defaults" }).expect(200);
    expect((await api(designer).get("/ai/prices")).body.data["studio.captions"]).toBe("0.15");
    const history = await dbClient.db.select().from(StudioAiPrices).where(eq(StudioAiPrices.featureKey, "studio.captions"));
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect((await audit("ai_prices.changed")).length).toBeGreaterThanOrEqual(2);
  });

  // ─── Finance ──────────────────────────────────────────────────────────────

  it("reports a closed month to Finance once, as a domain event, and shows the same figures to oversight", async () => {
    const [u] = await dbClient.db
      .insert(StudioAiUsage)
      .values([
        { userId: designer.id, featureKey: "studio.transcribe", costGhs: "9.00", units: "10", month: "2001-03", at: new Date("2001-03-10T10:00:00Z") },
        { userId: designer.id, featureKey: "studio.tag", costGhs: "0.08", units: "1", month: "2001-03", at: new Date("2001-03-11T10:00:00Z") },
      ])
      .returning();
    expect(u).toBeTruthy();
    const s = (await api(auditor).get("/ai/spend-summary?month=2001-03").expect(200)).body.data;
    expect(s).toMatchObject({ month: "2001-03", totalGhs: "9.08", uses: 2, currency: "GHS", reportedToFinance: false });
    await api(designer).get("/ai/spend-summary").expect(403);
    await api(auditor).get("/ai/spend-summary?month=March").expect(400);

    const first = await publishMonthlySpend("2001-03");
    expect(first.published).toBe(true);
    const events = await dbClient.db.select().from(OutboxEvents).where(and(eq(OutboxEvents.eventType, "studio.ai.spend_month"), eq(OutboxEvents.aggregateId, "2001-03")));
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ month: "2001-03", totalGhs: "9.08", uses: 2, byFeature: [{ feature: "studio.transcribe", costGhs: "9.00", uses: 1 }, { feature: "studio.tag", costGhs: "0.08", uses: 1 }] });
    expect(JSON.stringify(events[0].payload)).not.toContain(designer.id);
    expect((await publishMonthlySpend("2001-03")).published).toBe(false);
    expect((await publishMonthlySpend(monthOf())).published).toBe(false); // the month in progress is never sent
  });
});
