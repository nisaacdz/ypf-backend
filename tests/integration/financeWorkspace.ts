/**
 * Settings (backed by the policies the backend enforces), the Finance audit
 * trail, notifications worked out from approvals and decisions, and
 * approval reminders.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_MANUAL_JOURNAL_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, Funds } from "@/modules/finance/db/schema";
import { createDraft, decideJournal, submitDraft } from "@/modules/finance/services/journals";
import { getSetting, setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { CLAIM_POLICY_SETTING } from "@/modules/finance/services/claims";
import { financeAuditLog, getOrgSettings, updateOrgSettings } from "@/modules/finance/services/orgSettings";
import { listNotifications, markNotificationsRead, remindApprovers } from "@/modules/finance/services/notifications";
import { delegateApprovals } from "@/modules/finance/services/delegations";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stale = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 3600_000) });

async function person(label: string) {
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Ws", lastName: label, email: `ws-${label}-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
  return { id: c.id, actor: { type: "USER", constituentId: c.id } as Actor };
}

describe("settings, audit, notifications", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let accountant: Awaited<ReturnType<typeof person>>;
  let director: Awaited<ReturnType<typeof person>>;
  const code = `W${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "F")}`;
  const sys = systemActor("test");

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: sys, entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(eq(Funds.entityId, entity.id))).find((f) => f.code === "GEN")!.id;
    [accountant, director] = await Promise.all([person("accountant"), person("director")]);
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
      { constituentId: director.id, role: FinanceRoles.DIRECTOR, scopeType: "entity", scopeId: entity.id },
    ]);
    const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${FinanceWorkflows.MANUAL_JOURNAL} AND status = 'ACTIVE'`);
    if (n === 0) {
      const [a, b] = await Promise.all([person("adminA"), person("adminB")]);
      const draft = await createPolicyDraft({ docType: FinanceWorkflows.MANUAL_JOURNAL, rules: DEFAULT_MANUAL_JOURNAL_POLICY }, a.actor);
      await activatePolicy(draft.id, b.actor);
    }
  });

  it("settings: defaults from the enforced policies; changes need step-up and a reason and reach the policy", async () => {
    const s = await getOrgSettings(entity.id);
    expect(s.organisation).toMatchObject({ entityCode: code, baseCurrency: "GHS", timezone: "Africa/Accra" });
    expect(s.claims).toEqual({ receiptRequiredAbove: "50.00", maxAgeDays: 90, financeReviewAbove: "2000.00" });
    expect(s.advances).toEqual({ defaultDays: 14, maxDays: 60, graceDays: 3 });

    await expect(updateOrgSettings(entity.id, "claims", { ...s.claims, receiptRequiredAbove: "100.00" }, "Fewer receipts", director.actor, stale())).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(updateOrgSettings(entity.id, "claims", { ...s.claims, receiptRequiredAbove: "100.00" }, "x", director.actor, fresh())).rejects.toMatchObject({ statusCode: 422 });
    await expect(updateOrgSettings(entity.id, "claims", s.claims, "Nothing really", director.actor, fresh())).rejects.toMatchObject({ statusCode: 409 });
    const after = await updateOrgSettings(entity.id, "claims", { ...s.claims, receiptRequiredAbove: "100" }, "Fewer receipts for small things", director.actor, fresh());
    expect(after.claims.receiptRequiredAbove).toBe("100.00");
    expect(await getSetting<{ receiptRequiredAbove: string }>(entity.id, CLAIM_POLICY_SETTING)).toMatchObject({ receiptRequiredAbove: "100.00", maxReceiptAgeDays: 90 });

    await expect(updateOrgSettings(entity.id, "advances", { defaultDays: 90, maxDays: 30, graceDays: 3 }, "Longer trips", director.actor, fresh())).rejects.toMatchObject({ statusCode: 422 });
    await expect(updateOrgSettings(entity.id, "approvals", { ...s.approvals, directorLimit: "1.00" }, "Lower limit", director.actor, fresh())).rejects.toMatchObject({ code: "APPROVALS_IN_POLICY" });
    await expect(updateOrgSettings(entity.id, "organisation", { ...s.organisation, baseCurrency: "USD" }, "Dollars now", director.actor, fresh())).rejects.toMatchObject({ code: "FIXED_SETTING" });
    const org = await updateOrgSettings(entity.id, "organisation", { ...s.organisation, tin: "C0001234567", email: "finance@ypf.test" }, "Receipt details", director.actor, fresh());
    expect(org.organisation).toMatchObject({ tin: "C0001234567", email: "finance@ypf.test" });

    const log = await financeAuditLog({ limit: 50 });
    expect(log.intact).toBe(true);
    expect(log.events.some((e) => e.action === "ledger.setting_changed" && e.reason === "Receipt details" && e.actor === director.id)).toBe(true);
  });

  it("notifications: waiting for you, a reminder, the decision back to the submitter; read state kept", async () => {
    const draft = await createDraft({ entityId: entity.id, postingDate: "2026-03-01", memo: `Accrual ${code}`, lines: [{ accountId: acct["6200"], debit: "120.00", fundId: gen }, { accountId: acct["2200"], credit: "120.00" }] }, accountant.actor);
    await submitDraft(draft.id, accountant.actor);

    const forDirector = await listNotifications(entity.id, director.actor, { approvesBudgetMoves: true });
    const waiting = forDirector.find((n) => n.title === "Waiting for you: journal" && n.body?.includes("GHS 120.00"));
    expect(waiting).toMatchObject({ read: false, href: "/approvals", to: director.id });

    await expect(remindApprovers(FinanceWorkflows.MANUAL_JOURNAL, draft.id, director.actor, { isDirector: false })).rejects.toMatchObject({ statusCode: 403 });
    await remindApprovers(FinanceWorkflows.MANUAL_JOURNAL, draft.id, accountant.actor, { isDirector: false });
    await expect(remindApprovers(FinanceWorkflows.MANUAL_JOURNAL, draft.id, accountant.actor, { isDirector: false })).rejects.toMatchObject({ statusCode: 429 });
    const again = await listNotifications(entity.id, director.actor, { approvesBudgetMoves: true });
    expect(again.some((n) => n.title.startsWith("Reminder from Ws accountant"))).toBe(true);

    await markNotificationsRead(entity.id, director.actor, [waiting!.id], { approvesBudgetMoves: true });
    expect((await listNotifications(entity.id, director.actor, { approvesBudgetMoves: true })).find((n) => n.id === waiting!.id)?.read).toBe(true);

    await decideJournal(draft.id, "RETURN", "Add the invoice number", director.actor, fresh());
    const back = await listNotifications(entity.id, accountant.actor, { approvesBudgetMoves: false });
    expect(back.find((n) => n.title === "Your journal was sent back to you")).toMatchObject({ tone: "warn", href: `/ledger/journals/${draft.id}`, read: false });
    await markNotificationsRead(entity.id, accountant.actor, undefined, { approvesBudgetMoves: false });
    expect((await listNotifications(entity.id, accountant.actor, { approvesBudgetMoves: false })).every((n) => n.read)).toBe(true);
  });

  it("handing approvals over: only approvers; the Director's never go to someone who prepares payments", async () => {
    const until = new Date(Date.now() + 7 * 86_400_000);
    await expect(delegateApprovals({ delegateId: director.id, validUntil: until, reason: "Leave" }, accountant.actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(delegateApprovals({ delegateId: accountant.id, validUntil: until, reason: "Leave" }, director.actor)).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    const cover = await person("cover");
    const d = await delegateApprovals({ delegateId: cover.id, validUntil: until, reason: "Annual leave" }, director.actor);
    expect(d).toMatchObject({ delegatorId: director.id, delegateId: cover.id, permission: null, reason: "Annual leave" });
    expect((await listNotifications(entity.id, cover.actor, { approvesBudgetMoves: false })).some((n) => n.title === "Ws director handed you their approvals")).toBe(true);
  });
});
