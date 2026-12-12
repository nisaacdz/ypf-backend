/**
 * YPF Studio designs: validation, versions and hashes, scope for volunteers, duplicates and deletion, comments,
 * names, and the two-step sign-in every creative route needs.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { assignRole, type Actor } from "@/modules/core/public";
import { createSession } from "@/modules/core/identity/sessions";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioDesigns } from "@/modules/studio/db/schema";
import { collectNotes } from "@/modules/studio/services/sources";
import { designVersionHash } from "@/modules/studio/services/creative";
import { type P, api, band, creativeWorld, logo, made, person, photo, tag, title, variantOf } from "../studioCreativeWorld";

describe("YPF Studio creative: designs", () => {
  const w = creativeWorld();
  const { live, edits, asset, audit, newDesign } = w;
  let admin: Actor, lead: P, designer: P, designer2: P, contributor: P, volunteer: P, reviewer: P, member: P;
  beforeAll(() => {
    ({ admin, lead, designer, designer2, contributor, volunteer, reviewer, member } = w.who());
  });

  it("creating a design is validated: sizes, elements, embedded files, blocked AI operations", async () => {
    await api(member).post("/designs", { templateId: "blank", variants: variantOf([logo]) }).expect(403);
    await api(designer).post("/designs", { templateId: "blank", variants: variantOf([logo], "bad_size") }).expect(422);
    await api(designer).post("/designs", { templateId: "blank", variants: [{ format: "ig_post", scene: [{ id: "x", type: "bogus", x: 0, y: 0, w: 1, h: 1 }] }] }).expect(422);
    await api(designer).post("/designs", { templateId: "blank", variants: [] }).expect(422);
    await api(designer).post("/designs", { templateId: "blank", variants: [{ format: "ig_post", scene: [] }, { format: "ig_post", scene: [] }] }).expect(422);
    await api(designer).post("/designs", { templateId: randomUUID(), variants: variantOf([logo]) }).expect(422);
    const big = await api(designer).post("/designs", { templateId: "blank", variants: variantOf([{ id: "img", type: "image", x: 0, y: 0, w: 10, h: 10, src: `data:image/png;base64,${"A".repeat(30_000)}` }]) }).expect(422);
    expect(big.body.code).toBe("EMBEDDED_FILE");
    const blocked = await api(designer).post("/designs", { templateId: "blank", variants: variantOf([{ ...logo, faceSwap: true }]) }).expect(422);
    expect(blocked.body.code).toBe("AI_BLOCKED");
    const ok = await newDesign(designer, [band, title("Hello"), logo], { title: "  Summit recap  " });
    expect(ok).toMatchObject({ title: "Summit recap", ownerId: designer.id, templateId: null, aiUsed: [], brandCheck: null });
    expect((await audit("design.created")).some((e) => e.resourceId === ok.id)).toBe(true);
  });

  it("saving keeps versions, records the before and after hash, tells listeners, and only the owner or the design team may save", async () => {
    const d = await newDesign(contributor, [band, title("First words"), logo], { title: "Contributor design" });
    const [row] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, d.id));
    expect(row.contentHash).toBe(designVersionHash({ title: "Contributor design", variants: row.variants }));
    expect(row.aiTouched).toBe(false);

    await api(designer2).patch(`/designs/${d.id}`, { title: "Renamed by a designer" }).expect(200);
    await api(volunteer).patch(`/designs/${d.id}`, { title: "Nope" }).expect(404);
    await api(member).patch(`/designs/${d.id}`, { title: "Nope" }).expect(403);
    const rival = await person("rival");
    await assignRole({ constituentId: rival.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await api(rival).patch(`/designs/${d.id}`, { title: "Not yours" }).expect(403);

    edits.length = 0;
    await api(contributor).patch(`/designs/${d.id}`, { variants: variantOf([band, title("Second words"), logo]) }).expect(200);
    await api(contributor).patch(`/designs/${d.id}`, { variants: variantOf([band, title("Second words"), logo]) }).expect(200);
    const got = (await api(contributor).get(`/designs/${d.id}`).expect(200)).body.data;
    expect(got.history).toHaveLength(1);
    expect(got.history[0].variants[0].scene[1].text).toBe("First words");
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ kind: "design", id: d.id, by: contributor.id });
    expect(edits[0].hash).not.toBe(edits[0].previousHash);
    const [after] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, d.id));
    expect(after.contentHash).toBe(edits[0].hash);
    const ev = (await audit("design.edited")).filter((e) => e.resourceId === d.id);
    expect(ev.length).toBe(2);
    expect(ev[1]).toMatchObject({ before: { hash: edits[0].previousHash }, after: { hash: edits[0].hash } });

    // Retitle alone changes the hash too (a reviewer sees the title); copy alone doesn't.
    edits.length = 0;
    await api(contributor).patch(`/designs/${d.id}`, { copy: [{ platform: "instagram", caption: "Hi", hashtags: [], altText: "Alt" }] }).expect(200);
    expect(edits).toHaveLength(0);
    // Clients can't set the AI flag.
    await api(contributor).patch(`/designs/${d.id}`, { aiUsed: ["studio.captions"], aiTouched: true }).expect(200);
    expect((await api(contributor).get(`/designs/${d.id}`)).body.data.aiUsed).toEqual([]);
  });

  it("volunteers see their own designs, and others only when the library says the photos are in their scope", async () => {
    const mine = await newDesign(volunteer, [title("Mine"), logo], { title: "Volunteer's own" });
    const inScope = await newDesign(designer, [photo(asset.id), logo], { title: "Photos in scope" });
    const outOfScope = await newDesign(designer, [photo(asset.outside), logo], { title: "Photos elsewhere" });
    const plain = await newDesign(designer, [title("No photos"), logo], { title: "No photos" });
    const list = (await api(volunteer).get("/designs").expect(200)).body.data.map((x: { id: string }) => x.id);
    expect(list).toContain(mine.id);
    expect(list).toContain(inScope.id);
    expect(list).not.toContain(outOfScope.id);
    expect(list).not.toContain(plain.id);
    await api(volunteer).get(`/designs/${outOfScope.id}`).expect(404);
    await api(volunteer).get(`/designs/${inScope.id}`).expect(200);
    expect((await api(reviewer).get("/designs").expect(200)).body.data.map((x: { id: string }) => x.id)).toContain(outOfScope.id);
    await api(volunteer).post("/templates/from-design", { designId: mine.id, name: "Volunteer template", category: "x", description: "", lockBrand: true }).expect(403);
  });

  it("duplicates keep the AI label; deleting needs the owner or lead and is refused while a post is live", async () => {
    const d = await newDesign(designer, [title("Dup me"), logo], { title: "Original" });
    await dbClient.db.update(StudioDesigns).set({ aiUsed: ["studio.captions"], aiTouched: true }).where(eq(StudioDesigns.id, d.id));
    const copy = (await api(designer2).post(`/designs/${d.id}/duplicate`).expect(201)).body.data;
    expect(copy).toMatchObject({ title: "Original (copy)", ownerId: designer2.id, aiUsed: ["studio.captions"], requestId: null });
    expect(copy.id).not.toBe(d.id);

    live.add(d.id);
    await api(designer).del(`/designs/${d.id}`).expect(409);
    live.delete(d.id);
    await api(designer2).del(`/designs/${d.id}`).expect(403);
    await api(designer).del(`/designs/${d.id}`).expect(200);
    await api(lead).del(`/designs/${copy.id}`).expect(200);
    await api(designer).get(`/designs/${d.id}`).expect(404);
    expect((await audit("design.deleted")).some((e) => e.resourceId === d.id)).toBe(true);
  });

  it("comments pin to a point; anyone who can see the design comments and resolves; the owner is told", async () => {
    const d = await newDesign(designer, [title("Comment on me"), logo]);
    await api(reviewer).post(`/designs/${d.id}/comments`, { text: "x", x: 10, y: 10, format: "ig_post", page: 0 }).expect(422);
    await api(reviewer).post(`/designs/${d.id}/comments`, { text: "Move this up", x: 140, y: 10, format: "ig_post", page: 0 }).expect(422);
    await api(member).post(`/designs/${d.id}/comments`, { text: "Hello there", x: 10, y: 10, format: "ig_post", page: 0 }).expect(403);
    const list = (await api(reviewer).post(`/designs/${d.id}/comments`, { text: "Move this up", x: 40.5, y: 22, format: "ig_post", page: 0 }).expect(201)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ by: reviewer.id, text: "Move this up", x: 40.5, y: 22, format: "ig_post", page: 0, resolved: false });
    const note = await collectNotes({ constituentId: designer.id, roles: [] }, new Date(Date.now() - 60_000));
    expect(note.find((n) => n.id === `design-comment-${list[0].id}`)).toMatchObject({ href: `/designs/${d.id}`, body: "Move this up" });
    expect((await collectNotes({ constituentId: reviewer.id, roles: [] }, new Date(Date.now() - 60_000))).some((n) => n.id === `design-comment-${list[0].id}`)).toBe(false);

    await api(designer).post(`/designs/${d.id}/comments/${list[0].id}/resolve`, { resolved: true }).expect(200);
    expect((await api(designer).get(`/designs/${d.id}`)).body.data.comments[0].resolved).toBe(true);
    await api(designer).post(`/designs/${d.id}/comments/${list[0].id}/resolve`, { resolved: false }).expect(200);
    await api(designer).post(`/designs/${d.id}/comments/${randomUUID()}/resolve`).expect(404);
    await api(volunteer).post(`/designs/${d.id}/comments/${list[0].id}/resolve`).expect(404);
  });

  // ─── Templates ────────────────────────────────────────────────────────────
  it("names are given only for people who appear in creative work", async () => {
    const d = await newDesign(designer, [logo], { title: "Names" });
    const ids = [designer.id, member.id, "not-an-id"].join(",");
    const r = (await api(reviewer).get(`/creative-names?ids=${ids}`).expect(200)).body.data;
    expect(Object.keys(r)).toEqual([designer.id]);
    expect(r[designer.id]).toContain("designer");
    await api(member).get(`/creative-names?ids=${designer.id}`).expect(403);
    expect(d.id).toBeDefined();
  });

  it("everything needs two-step sign-in", async () => {
    // A session whose authenticator check is old.
    const email = `scr-old-${tag}@ypf.test`;
    const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Old", lastName: "Session", email }).returning();
    made.push(c.id);
    await assignRole({ constituentId: c.id, role: StudioRoles.DESIGNER }, admin);
    const s = await createSession({ constituentId: c.id, userId: randomUUID() });
    const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: c.id, email, fullName: "Old Session", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    const r = await request(server).get("/api/v1/studio/designs").set("Cookie", cookie).expect(403);
    expect(r.body.code).toBe("MFA_REQUIRED");
    await request(server).get("/api/v1/studio/designs").expect(401);
  });
});
