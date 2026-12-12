/**
 * YPF Studio security hardening: the public links refuse a dead link before they read an upload, a drawn signature
 * is decoded and bounded before it is kept, the larger JSON limit is for signed-in people only, and a post made by
 * hand can only point at the platform's own address.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "crypto";
import request from "supertest";
import sharp from "sharp";
import { inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { assignRole, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioDropLinks, StudioSignSheets } from "@/modules/studio/db/schema";
import { linkFor } from "@/modules/studio/services/publishing/publish";
import { makeKit, photo, type TestPerson } from "../studioHelpers";

const { tag, made, person, api, pub } = makeKit("ssec", "Sec");

describe("YPF Studio security", () => {
  let lead: TestPerson, member: TestPerson;
  let dropToken: string, sheetToken: string;

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Sec", lastName: "Admin", email: `ssec-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    const admin: Actor = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, member] = await Promise.all([person("lead"), person("member")]);
    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    dropToken = (await api(lead).post("/library/drop-links", { eventId: null, label: "Security", days: 7 }).expect(201)).body.data.link.token;
    sheetToken = (await api(lead).post("/library/sign-sheets", { eventId: null, label: "Security", days: 7 }).expect(201)).body.data.token;
  });

  afterAll(async () => {
    await dbClient.db.delete(StudioDropLinks).where(inArray(StudioDropLinks.createdBy, made));
    await dbClient.db.delete(StudioSignSheets).where(inArray(StudioSignSheets.createdBy, made));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  const DEAD = /expired or been switched off/;

  it("a dead or invented link is refused before its upload is read, and every dead link answers the same", async () => {
    const invented = `dl-${randomBytes(24).toString("base64url")}`;
    // No file at all: before the fix this was a 400 about the missing file (the body was read first), which also told a guesser nothing about the link.
    const guessed = await request(server).post(`/api/v1/studio-public/drop/${invented}`).expect(410);
    expect(guessed.body.message).toMatch(DEAD);
    const guessedSheet = await request(server).post(`/api/v1/studio-public/sign/cs-${randomBytes(24).toString("base64url")}`).expect(410);
    expect(guessedSheet.body.message).toMatch(DEAD);

    await api(lead).post("/library/drop-links/revoke", { token: dropToken }).expect(200);
    await api(lead).post("/library/sign-sheets/revoke", { token: sheetToken }).expect(200);
    const revoked = await pub.up(`/drop/${dropToken}`, await photo(), { title: "x", name: "Kofi Mensah" }).expect(410);
    expect(revoked.body.message).toBe(guessed.body.message);
    expect((await pub.get(`/drop/${dropToken}`).expect(410)).body).toEqual((await pub.get(`/drop/${invented}`).expect(410)).body);
    await request(server).post(`/api/v1/studio-public/sign/${sheetToken}`).expect(410);
  });

  it("a drawn signature is a bounded picture: too many pixels or too many bytes are refused, nothing is kept", async () => {
    const live = (await api(lead).post("/library/sign-sheets", { eventId: null, label: "Security two", days: 7 }).expect(201)).body.data.token as string;
    const sign = (file: Buffer) => request(server).post(`/api/v1/studio-public/sign/${live}`).attach("file", file, { filename: "sig.png" }).field("meta", JSON.stringify({ name: "Efua Owusu", scopes: ["internal"], isMinor: false }));
    // 3000 x 3000 = 9 million pixels, and a few kilobytes: small to send, large to decode.
    const bomb = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: "#ffffff" } }).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(400 * 1024);
    const refused = await sign(bomb).expect(422);
    expect(refused.body.code).toBe("BAD_SIGNATURE");
    await sign(randomBytes(2 * 1024 * 1024)).expect(413);
    const sheet = (await dbClient.db.select().from(StudioSignSheets).where(inArray(StudioSignSheets.createdBy, made))).find((s) => s.label === "Security two");
    expect(sheet?.signed).toBe(0);
  });

  it("the larger JSON limit is for signed-in people: someone without a sign-in is cut off at the platform's small default", async () => {
    const big = { title: "x".repeat(300 * 1024) };
    // Signed in (even without a Studio role): the body is read, then the route says no.
    await api(member).post("/designs", big).expect(403);
    // Not signed in: refused for its size, never reaching the sign-in check.
    const anon = await request(server).post("/api/v1/studio/designs").send(big);
    expect(anon.status).toBe(413);
    // A forged token is no better than none.
    const forged = await request(server).post("/api/v1/studio/designs").set("Cookie", "access_token=not.a.token").send(big);
    expect(forged.status).toBe(413);
  });

  it("a post made by hand points only at the platform's own https address", () => {
    expect(linkFor("instagram", "https://www.instagram.com/p/abc/")).toBe("https://www.instagram.com/p/abc/");
    expect(linkFor("whatsapp", "https://wa.me/233200000000")).toBe("https://wa.me/233200000000");
    expect(linkFor("whatsapp", null)).toBeNull();
    for (const bad of ["http://www.instagram.com/p/abc/", "javascript:alert(1)", "https://instagram.com.evil.example/p", "https://evil.example/?u=instagram.com", "https://instagram.com@evil.example/"]) {
      expect(() => linkFor("instagram", bad), bad).toThrow();
    }
    // Before the fix any https address passed for WhatsApp.
    expect(() => linkFor("whatsapp", "https://evil.example/join")).toThrow();
    expect(() => linkFor("linkedin", null)).toThrow();
  });
});
