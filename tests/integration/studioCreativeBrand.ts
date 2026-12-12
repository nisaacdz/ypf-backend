/**
 * YPF Studio brand kit (versions, proposals, approval PIN, never your own approval), fonts, and the pictures and
 * sounds a design embeds.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { and, gt, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioBrandKits } from "@/modules/studio/db/schema";
import { collectNotes, collectTasks } from "@/modules/studio/services/sources";
import { FONT, type P, PNG, api, creativeWorld, made, pin, tag, upload } from "../studioCreativeWorld";

describe("YPF Studio creative: brand kit, fonts and embedded media", () => {
  const w = creativeWorld();
  const { audit } = w;
  let lead: P, lead2: P, designer: P, designer2: P, contributor: P, volunteer: P, member: P, startVersion: number;
  beforeAll(() => {
    ({ lead, lead2, designer, designer2, contributor, volunteer, member, startVersion } = w.who());
  });

  // ─── Brand kit ────────────────────────────────────────────────────────────

  const kit = (over: Record<string, unknown> = {}) => ({
    colors: [{ name: "YPF purple", hex: "#4c1f78" }, { name: "Orange", hex: "#ff7f0b" }, { name: "White", hex: "#ffffff" }],
    fonts: [{ role: "Headings", family: "Playfair Display" }, { role: "Text", family: "Inter" }],
    tone: "Warm, hopeful and specific. Say young people.",
    banned: ["beneficiaries", "kids"],
    ...over,
  });

  it("everyone on the team reads the active kit; a member with no Studio role does not", async () => {
    const r = await api(designer).get("/brand-kit").expect(200);
    expect(r.body.data.colors.length).toBeGreaterThanOrEqual(2);
    expect(r.body.data.banned).toContain("kids");
    await api(member).get("/brand-kit").expect(403);
  });

  it("only the comms lead changes the kit, with a reason and the approval PIN; every change is a new version and audited", async () => {
    const body = { kit: kit({ banned: ["beneficiaries", "kids", `helpless-${tag}`] }), reason: "Add 'helpless' to the avoid list" };
    await api(designer).put("/brand-kit", body).expect(403);
    const noPin = await api(lead).put("/brand-kit", body).expect(403);
    expect(noPin.body.code).toBe("PIN_REQUIRED");
    await pin(lead);
    await api(lead).put("/brand-kit", { ...body, reason: "no" }).expect(422);
    await pin(lead);
    await api(lead).put("/brand-kit", { ...body, kit: kit({ colors: [{ name: "Bad", hex: "purple" }, { name: "x", hex: "#ffffff" }] }) }).expect(422);
    await pin(lead);
    await api(lead).put("/brand-kit", { kit: kit(), reason: "Setting the starting kit for tests" }).expect(200);
    await pin(lead);
    const same = await api(lead).put("/brand-kit", { kit: kit(), reason: "Same again, nothing changes" }).expect(422);
    expect(same.body.message).toMatch(/Nothing changed/);
    await pin(lead);
    await api(lead).put("/brand-kit", body).expect(200);
    // The PIN covered one action.
    await api(lead).put("/brand-kit", { kit: kit(), reason: "Put it back again" }).expect(403);

    const now = (await api(lead).get("/brand-kit")).body.data;
    expect(now.banned).toContain(`helpless-${tag}`);
    const versions = await dbClient.db.select().from(StudioBrandKits).where(and(gt(StudioBrandKits.version, startVersion), inArray(StudioBrandKits.createdBy, made)));
    expect(versions.length).toBe(2);
    expect(versions.filter((v) => v.active)).toHaveLength(1);
    const events = (await audit("brand_kit.changed")).filter((e) => e.actorId === lead.id);
    expect(events.length).toBe(2);
    expect(events[1].reason).toBe(body.reason);
    expect(JSON.stringify(events[1].metadata)).toMatch(new RegExp(`helpless-${tag}`));
  });

  it("designers propose; the lead decides, never their own; stale proposals can't be applied", async () => {
    const p = (await api(designer).post("/brand-proposals", { kit: kit({ tone: "Warm and plain. Say young people." }), reason: "Plainer tone of voice" }).expect(201)).body.data;
    expect(p).toMatchObject({ status: "PENDING", by: designer.id });
    await api(designer).post("/brand-proposals", { kit: kit(), reason: "x" }).expect(422);
    await api(contributor).post("/brand-proposals", { kit: kit(), reason: "Contributors can't propose" }).expect(403);

    expect((await api(designer).get("/brand-proposals").expect(200)).body.data.map((x: { id: string }) => x.id)).toContain(p.id);
    expect((await api(designer2).get("/brand-proposals").expect(200)).body.data).toEqual([]);
    expect((await api(contributor).get("/brand-proposals").expect(200)).body.data).toEqual([]);
    expect((await api(lead).get("/brand-proposals").expect(200)).body.data.map((x: { id: string }) => x.id)).toContain(p.id);

    const tasks = await collectTasks({ constituentId: lead.id, roles: [StudioRoles.COMMS_LEAD] });
    expect(tasks.find((t) => t.id === `brand-${p.id}`)).toMatchObject({ kind: "BRAND", href: "/settings?tab=brand" });
    expect(await collectTasks({ constituentId: designer.id, roles: [StudioRoles.DESIGNER] })).toEqual([]);

    await api(designer).post(`/brand-proposals/${p.id}/decide`, { approve: true }).expect(403);
    const noPin = await api(lead).post(`/brand-proposals/${p.id}/decide`, { approve: true }).expect(403);
    expect(noPin.body.code).toBe("PIN_REQUIRED");
    await pin(lead);
    await api(lead).post(`/brand-proposals/${p.id}/decide`, { approve: false, comment: "no" }).expect(422);
    await pin(lead);
    await api(lead).post(`/brand-proposals/${p.id}/decide`, { approve: true }).expect(200);
    expect((await api(lead).get("/brand-kit")).body.data.tone).toBe("Warm and plain. Say young people.");
    await pin(lead);
    await api(lead).post(`/brand-proposals/${p.id}/decide`, { approve: true }).expect(409);
    expect((await audit("brand_kit.proposal_approved")).length).toBeGreaterThanOrEqual(1);
    const note = await collectNotes({ constituentId: designer.id, roles: [] }, new Date(Date.now() - 60_000));
    expect(note.find((n) => n.id === `brand-decision-${p.id}`)).toMatchObject({ tone: "good" });

    // A proposal written against an older kit is outdated after another change.
    const q = (await api(designer).post("/brand-proposals", { kit: kit({ tone: "Another tone for young people." }), reason: "Another idea" }).expect(201)).body.data;
    await pin(lead);
    await api(lead).put("/brand-kit", { kit: kit({ tone: "Lead edits the tone directly." }), reason: "Direct change by the lead" }).expect(200);
    const listed = (await api(designer).get("/brand-proposals").expect(200)).body.data.find((x: { id: string }) => x.id === q.id);
    expect(listed.status).toBe("OUTDATED");
    await pin(lead);
    const stale = await api(lead).post(`/brand-proposals/${q.id}/decide`, { approve: true }).expect(409);
    expect(stale.body.message).toMatch(/Only a waiting|already been decided|changed since/);

    // Declining needs a reason; the proposer can withdraw their own only.
    const w = (await api(designer).post("/brand-proposals", { kit: kit({ tone: "Withdrawn idea for young people." }), reason: "An idea to withdraw" }).expect(201)).body.data;
    await api(designer2).post(`/brand-proposals/${w.id}/withdraw`).expect(404);
    await api(designer).post(`/brand-proposals/${w.id}/withdraw`).expect(200);
    await api(designer).post(`/brand-proposals/${w.id}/withdraw`).expect(409);
    const d = (await api(designer).post("/brand-proposals", { kit: kit({ tone: "Declined idea for young people." }), reason: "An idea to decline" }).expect(201)).body.data;
    await pin(lead);
    await api(lead).post(`/brand-proposals/${d.id}/decide`, { approve: false, comment: "Keep the current tone" }).expect(200);
    expect((await api(designer).get("/brand-proposals")).body.data.find((x: { id: string }) => x.id === d.id)).toMatchObject({ status: "DECLINED", comment: "Keep the current tone" });
  });

  it("the person who proposed can't approve it, even holding the lead role", async () => {
    const p = (await api(lead2).post("/brand-proposals", { kit: kit({ tone: "Lead two proposes a tone for young people." }), reason: "My own proposal" }).expect(201)).body.data;
    await pin(lead2);
    const r = await api(lead2).post(`/brand-proposals/${p.id}/decide`, { approve: true }).expect(403);
    expect(r.body.code).toBe("SOD_SELF_APPROVAL");
    await pin(lead);
    await api(lead).post(`/brand-proposals/${p.id}/decide`, { approve: false, comment: "Not needed right now" }).expect(200);
  });

  // ─── Fonts and embedded media ─────────────────────────────────────────────

  it("fonts are stored as files, read by the team, removed by their adder or the lead", async () => {
    await upload(member, "/fonts", FONT, "a.woff2", { name: "Nope" }).expect(403);
    await upload(designer, "/fonts", PNG, "a.png", { name: "Not a font" }).expect(400);
    await upload(designer, "/fonts", FONT, "a.woff2", { name: "x" }).expect(422);
    const f = (await upload(designer, "/fonts", FONT, "a.woff2", { name: `Caveat ${tag}` }).expect(201)).body.data;
    expect(f).toMatchObject({ name: `Caveat ${tag}`, createdBy: designer.id });
    expect(f.src).toBeUndefined();
    await upload(designer2, "/fonts", FONT, "a.woff2", { name: `caveat ${tag}` }).expect(409);

    expect((await api(contributor).get("/fonts").expect(200)).body.data.map((x: { id: string }) => x.id)).toContain(f.id);
    await api(volunteer).get(`/fonts/${f.id}/file`).expect(404); // a scoped volunteer opens a font only through a design they can see (studioHardening)
    const file = await api(contributor).get(`/fonts/${f.id}/file`).expect(200);
    expect(file.headers["content-type"]).toBe("font/woff2");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
    await api(member).get(`/fonts/${f.id}/file`).expect(403);

    await api(designer2).del(`/fonts/${f.id}`).expect(403);
    await api(lead).del(`/fonts/${f.id}`).expect(200);
    await api(lead).del(`/fonts/${f.id}`).expect(200);
    await api(designer).get(`/fonts/${f.id}/file`).expect(404);
    expect((await audit("font.removed")).length).toBeGreaterThanOrEqual(1);
  });

  it("pictures and sounds a design embeds are uploaded once and opened through the sign-in", async () => {
    await upload(member, "/creative-media", PNG, "a.png").expect(403);
    await upload(designer, "/creative-media", Buffer.from("just text"), "a.txt").expect(400);
    const m = (await upload(designer, "/creative-media", PNG, "a.png").expect(201)).body.data;
    expect(m).toMatchObject({ kind: "image", mime: "image/png" });
    await api(contributor).get(`/creative-media/${m.id}`).expect(404); // not embedded anywhere yet: only its uploader (see studioHardening)
    const got = await api(designer).get(`/creative-media/${m.id}`).expect(200);
    expect(got.headers["content-type"]).toBe("image/png");
    await api(member).get(`/creative-media/${m.id}`).expect(403);
    await api(designer).get(`/creative-media/${randomUUID()}`).expect(404);
  });

  // ─── Designs ──────────────────────────────────────────────────────────────
});
