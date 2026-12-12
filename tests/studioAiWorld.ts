/**
 * Shared setup for the YPF Studio AI tests (studioAi*.ts): the people and their roles, the scripted AI provider,
 * and the cleanup of everything the file made.
 */
import { beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { assignRole, setAiProvider, type Actor } from "@/modules/core/public";
import { AuditEvents, OutboxEvents, RoleAssignments } from "@/modules/core/db/schema";
import { FakeProvider } from "@/modules/core/ai/providers/fake";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAiBudgets, StudioAiChats, StudioAiPersonLimits, StudioAiPrices, StudioAiSpendReports, StudioAiUsage } from "@/modules/studio/db/schema";
import { makeKit, type TestPerson } from "./studioHelpers";

export const reply = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
export const uuidOf = () => randomUUID();

const kit = makeKit("sai", "Ai");
export const { tag, made, person, api } = kit;
export type P = TestPerson;

export function aiWorld() {
  let lead: P, designer: P, other: P, auditor: P, member: P;
  let fake: FakeProvider;
  const useFake = (fallback = "Studio is for the media team.") => {
    fake = new FakeProvider(reply(fallback));
    setAiProvider(fake);
    return fake;
  };
  const usageRows = (id: string) => dbClient.db.select().from(StudioAiUsage).where(eq(StudioAiUsage.userId, id));
  const audit = (action: string) => dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, action)));

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Studio", lastName: `Admin${tag}`, email: `sai-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    const admin: Actor = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, designer, other, auditor, member] = await Promise.all([person("Lead", { legacy: [StudioRoles.COMMS_LEAD] }), person("Designer", { legacy: [StudioRoles.DESIGNER] }), person("Other", { legacy: [StudioRoles.CONTRIBUTOR] }), person("Auditor", { legacy: [StudioRoles.AUDITOR] }), person("Plain")]);
    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "AI budget test" }, admin);
    await assignRole({ constituentId: designer.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: other.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await assignRole({ constituentId: auditor.id, role: StudioRoles.AUDITOR, reason: "AI budget test" }, admin);
    await dbClient.db.delete(OutboxEvents).where(and(eq(OutboxEvents.eventType, "studio.ai.spend_month"), eq(OutboxEvents.aggregateId, "2001-03")));
    await dbClient.db.delete(StudioAiSpendReports).where(eq(StudioAiSpendReports.month, "2001-03"));
    useFake();
  });

  afterAll(async () => {
    setAiProvider(null);
    const db = dbClient.db;
    await db.delete(StudioAiChats).where(inArray(StudioAiChats.ownerId, made));
    await db.delete(StudioAiUsage).where(inArray(StudioAiUsage.userId, made));
    await db.delete(StudioAiPersonLimits).where(inArray(StudioAiPersonLimits.userId, made));
    await db.delete(StudioAiPrices).where(inArray(StudioAiPrices.setBy, made));
    await db.delete(StudioAiBudgets).where(inArray(StudioAiBudgets.raisedBy, made));
    await db.delete(StudioAiSpendReports).where(like(StudioAiSpendReports.month, "2001-%"));
    await db.delete(OutboxEvents).where(and(eq(OutboxEvents.eventType, "studio.ai.spend_month"), eq(OutboxEvents.aggregateId, "2001-03")));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });
  return { useFake, usageRows, audit, who: () => ({ lead, designer, other, auditor, member, fake }) };
}
