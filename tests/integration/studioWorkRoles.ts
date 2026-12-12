/**
 * YPF Studio role changes through the core engine (asked by the comms lead, decided by the UMS super admin),
 * the audit trail and the dashboard.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { registerDashboardPart } from "@/modules/studio/services/dashboard";
import { type P, get, makeWorkTrail, post, tag, workWorld } from "../studioWorkWorld";

// The "last comms lead" rule counts every lead in the database, and a shared test database holds leads from other
// test files and earlier runs. For that one test, only the people made here count as leads.
const onlyThese: { ids: Set<string> | null } = { ids: null };
vi.mock("@/modules/core/public", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/modules/core/public")>();
  return {
    ...real,
    activeRoleHolders: async (...args: Parameters<typeof real.activeRoleHolders>) => {
      const ids = await real.activeRoleHolders(...args);
      return onlyThese.ids ? ids.filter((id) => onlyThese.ids!.has(id)) : ids;
    },
  };
});

describe("YPF Studio work: role changes, audit and dashboard", () => {
  const w = workWorld();
  let lead: P, lead2: P, designer: P, member: P, auditor: P, superAdmin: P, target: P, staff: P, vol: P, chapterA: { id: string; name: string };
  beforeAll(() => {
    ({ lead, lead2, designer, member, auditor, superAdmin, target, staff, vol, chapterA } = w.who());
  });
  beforeAll(async () => {
    await makeWorkTrail({ lead, designer, staff, vol, chapterA });
  });

  describe("role changes", () => {
    let changeId: string;
    it("is asked by the comms lead and decided by the UMS super admin, never by or for yourself", async () => {
      await post(designer, "/roles/requests", { personId: target.id, roles: [StudioRoles.DESIGNER], chapters: [], reason: "joins the team" }).expect(403);
      await post(lead, "/roles/requests", { personId: lead.id, roles: [], chapters: [], reason: "step down" }).expect(403);
      await post(lead, "/roles/requests", { personId: target.id, roles: ["core.security_admin"], chapters: [], reason: "sneaky" }).expect(400);
      await post(lead, "/roles/requests", { personId: target.id, roles: [StudioRoles.DESIGNER], chapters: [], reason: "no" }).expect(400);
      await post(lead, "/roles/requests", { personId: target.id, roles: [StudioRoles.VOLUNTEER], chapters: [], reason: "needs a chapter" }).expect(422);
      await post(lead, "/roles/requests", { personId: target.id, roles: [], chapters: [], reason: "already nothing" }).expect(422);
      await post(lead, "/roles/requests", { personId: null, person: { name: "Nobody", email: "nobody-at-all@ypf.test", title: "" }, roles: [StudioRoles.DESIGNER], chapters: [], reason: "new hire" }).expect(404);

      const res = await post(lead, "/roles/requests", { personId: target.id, roles: [StudioRoles.DESIGNER, StudioRoles.VOLUNTEER], chapters: [chapterA.name], reason: "joins the team as NSS" }).expect(201);
      const r = res.body.data.request;
      changeId = r.id;
      expect(r).toMatchObject({ personId: target.id, status: "PENDING", rolesBefore: [], reason: "joins the team as NSS", requestedBy: lead.id });
      expect([...r.roles].sort()).toEqual([StudioRoles.DESIGNER, StudioRoles.VOLUNTEER]);
      expect(r.chapters).toEqual([chapterA.name]);
      // Nothing changes until it's approved.
      expect((await get(target, "/me")).body.data.roles).toEqual([]);
      await post(lead, "/roles/requests", { personId: target.id, roles: [StudioRoles.DESIGNER], chapters: [], reason: "again, please" }).expect(409);
      const seenByLead = (await get(lead, "/roles/requests").expect(200)).body.data.rows.filter((x: { personId: string }) => x.personId === target.id);
      expect(seenByLead).toHaveLength(1);
      expect(seenByLead[0].id).toBe(changeId);
      expect((await get(designer, "/roles/requests").expect(200)).body.data.rows).toEqual([]);
    });

    it("needs the super admin's approval, a reason to decline, and someone other than the asker", async () => {
      await post(lead, `/roles/requests/${changeId}/decide`, { approve: true }).expect(403);
      await post(designer, `/roles/requests/${changeId}/decide`, { approve: true }).expect(403);
      await post(superAdmin, `/roles/requests/${changeId}/decide`, { approve: false, comment: "no" }).expect(422);
      await post(superAdmin, `/roles/requests/${randomUUID()}/decide`, { approve: true }).expect(404);
      const done = await post(superAdmin, `/roles/requests/${changeId}/decide`, { approve: true, comment: "Welcome" }).expect(200);
      expect(done.body.data.request).toMatchObject({ status: "APPROVED", decidedBy: superAdmin.id, comment: "Welcome" });
      expect([...done.body.data.request.roles].sort()).toEqual([StudioRoles.DESIGNER, StudioRoles.VOLUNTEER]);
      expect(done.body.data.request.rolesBefore).toEqual([]);
      const me = (await get(target, "/me")).body.data;
      expect([...me.roles].sort()).toEqual([StudioRoles.DESIGNER, StudioRoles.VOLUNTEER]);
      expect(me.chapters).toBeNull();
      await post(superAdmin, `/roles/requests/${changeId}/decide`, { approve: true }).expect(409);
      // A volunteer role asked for through a request still ends within a year.
      const [row] = await dbClient.db.select().from(RoleAssignments).where(and(eq(RoleAssignments.constituentId, target.id), eq(RoleAssignments.role, StudioRoles.VOLUNTEER), isNull(RoleAssignments.revokedAt)));
      expect(row.validUntil && row.validUntil.getTime() - Date.now() <= 367 * 86_400_000).toBe(true);
    });

    it("removes a role: asked, declined once, withdrawn once, approved once", async () => {
      const ask = (reason: string) => post(lead, "/roles/requests", { personId: target.id, roles: [StudioRoles.DESIGNER], chapters: [], reason });
      const first = (await ask("volunteer work is finished").expect(201)).body.data.request;
      expect(first).toMatchObject({ status: "PENDING", rolesBefore: expect.arrayContaining([StudioRoles.DESIGNER, StudioRoles.VOLUNTEER]) });
      expect(first.roles).toEqual([StudioRoles.DESIGNER]);
      await post(superAdmin, `/roles/requests/${first.id}/decide`, { approve: false, comment: "Keep them until the summit" }).expect(200);
      expect((await get(target, "/me")).body.data.roles).toHaveLength(2);

      const second = (await ask("asking once more").expect(201)).body.data.request;
      await post(designer, `/roles/requests/${second.id}/withdraw`).expect(404);
      await post(lead, `/roles/requests/${second.id}/withdraw`).expect(200);
      await post(lead, `/roles/requests/${second.id}/withdraw`).expect(409);
      await post(superAdmin, `/roles/requests/${second.id}/decide`, { approve: true }).expect(409);

      const third = (await ask("final answer").expect(201)).body.data.request;
      await post(superAdmin, `/roles/requests/${third.id}/decide`, { approve: true }).expect(200);
      expect((await get(target, "/me")).body.data).toEqual({ roles: [StudioRoles.DESIGNER], chapters: null });
      const all = ((await get(superAdmin, "/roles/requests").expect(200)).body.data.rows as { status: string; personId: string }[]).filter((x) => x.personId === target.id);
      expect(all.map((x) => x.status).sort()).toEqual(["APPROVED", "APPROVED", "DECLINED", "WITHDRAWN"]);
    });

    it("keeps Studio's last comms lead", async () => {
      onlyThese.ids = new Set([lead.id, lead2.id]);
      // Each lead asks for the other's removal. The first approval is fine; the second would leave Studio with none.
      const a = (await post(lead, "/roles/requests", { personId: lead2.id, roles: [], chapters: [], reason: "moves to another team" }).expect(201)).body.data.request;
      const b = (await post(lead2, "/roles/requests", { personId: lead.id, roles: [], chapters: [], reason: "moves to another team too" }).expect(201)).body.data.request;
      await post(superAdmin, `/roles/requests/${a.id}/decide`, { approve: true }).expect(200);
      expect((await get(lead2, "/me")).body.data.roles).toEqual([]);
      const refused = await post(superAdmin, `/roles/requests/${b.id}/decide`, { approve: true }).expect(409);
      expect(refused.body.code).toBe("LAST_LEAD");
      expect((await get(lead, "/me")).body.data.roles).toEqual([StudioRoles.COMMS_LEAD]);
      await post(superAdmin, `/roles/requests/${b.id}/decide`, { approve: false, comment: "Studio needs a comms lead" }).expect(200);
      onlyThese.ids = null;
    });
  });

  describe("audit, dashboard", () => {
    it("shows the trail to those who may read it, in the screen's shape", async () => {
      await get(designer, "/audit").expect(403);
      await get(member, "/audit").expect(403);
      const res = await get(auditor, "/audit").expect(200);
      expect(res.body.data.intact).toBe(true);
      const e = res.body.data.events.find((x: { action: string; target: string }) => x.action === "studio.request_assigned" && x.target === `Thank-you post ${tag}`);
      expect(e).toMatchObject({ actor: lead.id, target: `Thank-you post ${tag}`, hash: expect.any(String) });
      expect(res.body.data.names[lead.id]).toBe(lead.name);
      const actions = new Set(res.body.data.events.map((x: { action: string }) => x.action));
      for (const a of ["studio.request_created", "studio.request_moved", "studio.request_declined", "studio.request_cancelled", "studio.request_reopened", "studio.campaign_created", "studio.campaign_deleted", "studio.volunteer_invited", "studio.volunteer_revoked", "studio.roles_change_requested", "studio.roles_change_approved", "studio.roles_change_declined", "studio.roles_change_withdrawn"]) {
        expect(actions.has(a), a).toBe(true);
      }
    });

    it("has the screen's shape from every area, merges what areas add, and skips one that fails", async () => {
      await get(member, "/dashboard").expect(403);
      const empty = (await get(designer, "/dashboard").expect(200)).body.data.data;
      // What the other areas report depends on the data in the database, so check the shape, not the figures.
      const money = expect.stringMatching(/^\d+\.\d{2}$/);
      expect(empty).toMatchObject({ upcoming: expect.any(Array), inReview: expect.any(Number), recent: expect.any(Array), published30: expect.any(Number), needsConsent: expect.any(Number), ai: { spent: money, cap: money, mine: money, perUser: money } });
      expect(empty.myRequests.map((r: { title: string }) => r.title)).toContain(`Linked ${tag}`);
      expect(empty.myRequests.every((r: { status: string }) => ["todo", "doing", "review"].includes(r.status))).toBe(true);

      registerDashboardPart("test.publishing", async () => ({ inReview: 3, published30: 7 }));
      registerDashboardPart("test.broken", async () => { throw new Error("boom"); });
      const merged = (await get(designer, "/dashboard").expect(200)).body.data.data;
      expect(merged).toMatchObject({ inReview: 3, published30: 7, needsConsent: expect.any(Number), recent: expect.any(Array) });
    });
  });
});
