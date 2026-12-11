/**
 * YPF Studio media requests: who may raise and see them, lead time, files, the comms lead's notifications,
 * assignment, the board, comments and links to work, and cancelling, declining and reopening.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import server from "@/configs/server";
import { HrRoles } from "@/modules/hr/public";
import { storeBlob } from "@/modules/studio/services/blobs";
import { linkRequestWork } from "@/modules/studio/services/work/requestFlow";
import { registerWorkTarget } from "@/modules/studio/services/work/targets";
import { type P, PNG, brief, get, patch, person, post, put, tag, workWorld } from "../studioWorkWorld";
import { inDays } from "../studioHelpers";

describe("YPF Studio work: media requests", () => {
  const w = workWorld();
  let lead: P, designer: P, contributor: P, staff: P, member: P, auditor: P, chapterA: { id: string; name: string }, eventA: string, requestId: string;
  beforeAll(() => {
    ({ lead, designer, contributor, staff, member, auditor, chapterA, eventA } = w.who());
  });

  describe("media requests", () => {
    it("is only for signed-in staff on a two-step session", async () => {
      await post(member, "/requests", brief()).expect(403);
      const weak = await person("Weak", { grant: [HrRoles.OFFICER], mfa: false });
      const r = await post(weak, "/requests", brief()).expect(403);
      expect(r.body.code ?? r.body.message).toMatch(/MFA|two-step/i);
      await request(server).get("/api/v1/studio/requests").expect(401);
    });

    it("enforces the lead time, the urgent reason, real events and your own files", async () => {
      const soon = await post(staff, "/requests", brief({ deadline: inDays(1) })).expect(422);
      expect(soon.body.message).toMatch(/at least 3 working days/);
      await post(staff, "/requests", brief({ deadline: inDays(1), priority: "urgent", urgentReason: "" })).expect(422);
      await post(staff, "/requests", brief({ deadline: inDays(-3), priority: "urgent", urgentReason: "Partner visit moved" })).expect(422);
      await post(staff, "/requests", brief({ title: "x" })).expect(400);
      await post(staff, "/requests", brief({ channels: [] })).expect(400);
      await post(staff, "/requests", brief({ channels: ["myspace"] })).expect(400);
      await post(staff, "/requests", brief({ eventId: randomUUID() })).expect(422);
      await post(staff, "/requests", brief({ campaign: "No such campaign" })).expect(422);
      const mine = await storeBlob(PNG, designer.id);
      const other = await post(staff, "/requests", brief({ attachments: [{ id: mine.id, name: "logo.png" }] })).expect(422);
      expect(other.body.message).toMatch(/uploaded properly/);
      await post(staff, "/requests", brief({ attachments: [{ id: randomUUID(), name: "ghost.png" }] })).expect(422);
      await post(staff, "/requests", brief({ deadline: inDays(1), priority: "urgent", urgentReason: "Partner visit moved to Friday" })).expect(201);
    });

    it("raises a request with files, an event and an audit row", async () => {
      const blob = await storeBlob(PNG, staff.id);
      const res = await post(staff, "/requests", brief({ eventId: eventA, from: "people", audience: "Partners", keyMessage: "Thank you", attachments: [{ id: blob.id, name: "logo.png" }] })).expect(201);
      requestId = res.body.data.id;
      const one = await get(staff, `/requests/${requestId}`).expect(200);
      const r = one.body.data.request;
      expect(r).toMatchObject({ id: requestId, from: "people", status: "todo", assigneeId: null, requesterId: staff.id, eventId: eventA, canManage: false, canEdit: true, priority: "normal", linked: null });
      expect(r.event).toMatchObject({ id: eventA, chapter: chapterA.name });
      expect(r.attachments).toEqual([{ id: blob.id, name: "logo.png", url: `/requests/${requestId}/attachments/${blob.id}`, size: PNG.length, type: "image/png" }]);
      expect(r.history.map((h: { text: string }) => h.text)).toEqual(["Requested"]);
      expect(one.body.data.names[staff.id]).toBe(staff.name);

      const audit = await get(lead, "/audit").expect(200);
      expect(audit.body.data.events.some((e: { action: string; target: string }) => e.action === "studio.request_created" && e.target === `Thank-you post ${tag}`)).toBe(true);
    });

    it("shows each person only what they may see", async () => {
      const ids = async (w: P, path = "/requests") => (await get(w, path).expect(200)).body.data.rows.map((r: { id: string }) => r.id);
      expect(await ids(staff)).toContain(requestId);
      expect(await ids(staff, "/requests/mine")).toContain(requestId);
      expect(await ids(lead)).toContain(requestId);
      expect(await ids(designer)).toContain(requestId);
      expect(await ids(auditor)).toContain(requestId);
      expect(await ids(member)).toEqual([]);
      await get(member, `/requests/${requestId}`).expect(404);
      const asLead = (await get(lead, `/requests/${requestId}`).expect(200)).body.data.request;
      expect(asLead).toMatchObject({ canManage: true, canEdit: true });
      expect((await get(designer, `/requests/${requestId}`).expect(200)).body.data.request).toMatchObject({ canManage: false, canEdit: false });
    });

    it("opens a reference file only through a request you can see", async () => {
      const r = (await get(staff, `/requests/${requestId}`)).body.data.request;
      const url = `/requests/${requestId}/attachments/${r.attachments[0].id}`;
      const ok = await get(designer, url).expect(200);
      expect(ok.headers["content-type"]).toBe("image/png");
      expect(ok.headers["x-content-type-options"]).toBe("nosniff");
      await get(member, url).expect(404);
      await get(staff, `/requests/${requestId}/attachments/${randomUUID()}`).expect(404);
    });

    it("tells the comms lead about a new request, honours 'tell me when', and remembers what's read", async () => {
      const notes = (await get(lead, "/notifications").expect(200)).body.data as { id: string; title: string; read: boolean; body: string }[];
      const n = notes.find((x) => x.title === `New request: Thank-you post ${tag}`);
      expect(n).toBeTruthy();
      expect(n!.body).toContain(staff.name);
      expect(notes.some((x) => x.title.startsWith("URGENT request"))).toBe(true);
      expect(notes.every((x) => !x.read)).toBe(true);
      // The designer is not the lead: nothing yet.
      expect(((await get(designer, "/notifications")).body.data as { title: string }[]).some((x) => x.title.includes(tag))).toBe(false);

      await post(lead, "/notifications/read", { ids: [n!.id] }).expect(200);
      const after = (await get(lead, "/notifications")).body.data as { id: string; read: boolean }[];
      expect(after.find((x) => x.id === n!.id)!.read).toBe(true);
      await post(lead, "/notifications/read", {}).expect(200);
      expect(((await get(lead, "/notifications")).body.data as { read: boolean }[]).every((x) => x.read)).toBe(true);

      await put(lead, "/notify-prefs", { requests: { inApp: false, email: true } }).expect(200);
      expect((await get(lead, "/notify-prefs")).body.data).toEqual({ requests: { inApp: false, email: true } });
      expect(((await get(lead, "/notifications")).body.data as { title: string }[]).some((x) => x.title.includes("request"))).toBe(false);
      await put(lead, "/notify-prefs", { requests: { inApp: true, email: true } }).expect(200);
      await put(lead, "/notify-prefs", { "BAD KEY": { inApp: true, email: true } }).expect(400);
      await put(lead, "/notify-prefs", { requests: { inApp: "yes" } }).expect(400);
    });

    it("lets the requester change the brief only until work starts", async () => {
      await patch(contributor, `/requests/${requestId}`, { title: "Hijacked" }).expect(403);
      await patch(staff, `/requests/${requestId}`, { title: `Thank-you post ${tag}`, brief: "We handed out 300 book packs, and want to thank every partner by name." }).expect(200);
      // A change names only what it changes: the event, files and the rest stay.
      const kept = (await get(staff, `/requests/${requestId}`)).body.data.request;
      expect(kept).toMatchObject({ eventId: eventA, from: "people", audience: "Partners", brief: "We handed out 300 book packs, and want to thank every partner by name." });
      expect(kept.attachments).toHaveLength(1);
      await patch(staff, `/requests/${requestId}`, { eventId: randomUUID() }).expect(422);
      await patch(staff, `/requests/${requestId}`, { deadline: inDays(1) }).expect(422);
    });

    it("assigns only to makers, only by the comms lead", async () => {
      await post(designer, `/requests/${requestId}/assign`, { assigneeId: designer.id }).expect(403);
      await post(staff, `/requests/${requestId}/assign`, { assigneeId: designer.id }).expect(403);
      const notMaker = await post(lead, `/requests/${requestId}/assign`, { assigneeId: contributor.id }).expect(422);
      expect(notMaker.body.code).toBe("NOT_A_MAKER");
      await post(lead, `/requests/${requestId}/assign`, { assigneeId: member.id }).expect(422);
      await post(lead, `/requests/${requestId}/assign`, { assigneeId: designer.id }).expect(200);

      const r = (await get(lead, `/requests/${requestId}`)).body.data.request;
      expect(r).toMatchObject({ assigneeId: designer.id, status: "doing" });
      expect(r.history.map((h: { text: string }) => h.text)).toContain(`Assigned to ${designer.name}`);
      // Everyone concerned hears of it; the designer has it on their list.
      expect(((await get(designer, "/notifications")).body.data as { title: string }[]).some((x) => x.title === `New for you: Thank-you post ${tag}`)).toBe(true);
      expect(((await get(staff, "/notifications")).body.data as { title: string; body: string }[]).find((x) => x.title === `Assigned: Thank-you post ${tag}`)?.body).toContain(designer.name);
      const tasks = (await get(designer, "/tasks").expect(200)).body.data as { kind: string; title: string }[];
      expect(tasks.some((t) => t.kind === "REQUEST" && t.title === `Thank-you post ${tag}`)).toBe(true);
      // The lead's own list holds what nobody has been given yet, not this one.
      expect(((await get(lead, "/tasks")).body.data as { id: string }[]).some((t) => t.id === `as-${requestId}`)).toBe(false);
      await patch(staff, `/requests/${requestId}`, { title: "Too late" }).expect(409);
    });

    it("moves along the board by the person doing it or the lead, and tells the requester", async () => {
      await post(staff, `/requests/${requestId}/status`, { status: "done" }).expect(403);
      await post(contributor, `/requests/${requestId}/status`, { status: "review" }).expect(403);
      await post(designer, `/requests/${requestId}/status`, { status: "cancelled" }).expect(400);
      await post(designer, `/requests/${requestId}/status`, { status: "review" }).expect(200);
      const note = ((await get(staff, "/notifications")).body.data as { title: string }[]).find((x) => x.title === `Ready for you to check: Thank-you post ${tag}`);
      expect(note).toBeTruthy();
      await post(lead, `/requests/${requestId}/status`, { status: "done" }).expect(200);
      expect(((await get(staff, "/notifications")).body.data as { title: string; tone: string }[]).find((x) => x.title === `Done: Thank-you post ${tag}`)?.tone).toBe("good");
      const unassigned = (await post(staff, "/requests", brief({ title: `Unassigned ${tag}` })).expect(201)).body.data.id;
      await post(lead, `/requests/${unassigned}/status`, { status: "doing" }).expect(409);
    });

    it("takes comments, links work (starting it), and notifies the other side", async () => {
      await post(staff, `/requests/${requestId}/comments`, { text: "x" }).expect(400);
      await post(member, `/requests/${requestId}/comments`, { text: "Let me in" }).expect(404);
      await post(staff, `/requests/${requestId}/comments`, { text: "Please use the green logo." }).expect(200);
      expect(((await get(designer, "/notifications")).body.data as { title: string; body: string }[]).find((x) => x.title === `Comment on Thank-you post ${tag}`)?.body).toBe("Please use the green logo.");

      const fresh = (await post(staff, "/requests", brief({ title: `Linked ${tag}` })).expect(201)).body.data.id;
      const design = randomUUID();
      await post(staff, `/requests/${fresh}/links`, { kind: "design", refId: design, title: "Poster" }).expect(403);
      registerWorkTarget("design", { exists: async (id) => id === design });
      await post(designer, `/requests/${fresh}/links`, { kind: "design", refId: randomUUID(), title: "Ghost" }).expect(404);
      await post(designer, `/requests/${fresh}/links`, { kind: "design", refId: design, title: "Poster" }).expect(200);
      const r = (await get(designer, `/requests/${fresh}`)).body.data.request;
      expect(r).toMatchObject({ status: "doing", assigneeId: designer.id, linked: { kind: "design", id: design } });
      expect(r.links).toEqual([{ kind: "design", id: design, title: "Poster" }]);
      expect(((await get(staff, "/notifications")).body.data as { title: string }[]).some((x) => x.title === `Work started: Linked ${tag}`)).toBe(true);
      // Creative and Publishing start work for a request through the service.
      const video = randomUUID();
      await linkRequestWork(fresh, "video", video, "Reel", designer.id);
      expect((await get(designer, `/requests/${fresh}`)).body.data.request.links).toHaveLength(2);
    });

    it("cancels, declines (with a reason) and reopens", async () => {
      const id = (await post(staff, "/requests", brief({ title: `Closing ${tag}` })).expect(201)).body.data.id;
      await post(designer, `/requests/${id}/decline`, { reason: "Not ours to do" }).expect(403);
      await post(lead, `/requests/${id}/decline`, { reason: "no" }).expect(422);
      await post(lead, `/requests/${id}/decline`, { reason: "We can't take video this month; try the partner's team." }).expect(200);
      const declined = (await get(staff, `/requests/${id}`)).body.data.request;
      expect(declined).toMatchObject({ status: "declined", declineReason: "We can't take video this month; try the partner's team." });
      expect(((await get(staff, "/notifications")).body.data as { title: string; body: string }[]).find((x) => x.title === `Request declined: Closing ${tag}`)?.body).toContain("partner's team");
      await post(lead, `/requests/${id}/decline`, { reason: "Again please" }).expect(409);
      await post(contributor, `/requests/${id}/reopen`).expect(403);
      await post(staff, `/requests/${id}/reopen`).expect(200);
      expect((await get(staff, `/requests/${id}`)).body.data.request).toMatchObject({ status: "todo", declineReason: null });
      await post(staff, `/requests/${id}/reopen`).expect(409);

      await post(contributor, `/requests/${id}/cancel`, {}).expect(403);
      await post(staff, `/requests/${id}/cancel`, { reason: "Event postponed" }).expect(200);
      const c = (await get(staff, `/requests/${id}`)).body.data.request;
      expect(c.status).toBe("cancelled");
      expect(c.history.map((h: { text: string }) => h.text)).toContain("Cancelled: Event postponed");
      await post(staff, `/requests/${id}/cancel`, {}).expect(409);
      await post(designer, `/requests/${id}/status`, { status: "doing" }).expect(403);
      await patch(staff, `/requests/${id}`, { title: "Edit closed" }).expect(409);
    });
  });
});
