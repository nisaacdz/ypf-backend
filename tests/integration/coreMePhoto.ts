/** GET /core/me carries the person's profile photo, so every YPF app can show it. */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";

const made: { constituents: string[]; media: string[] } = { constituents: [], media: [] };

async function person(withPhoto: boolean) {
  const email = `me-photo-${randomUUID().slice(0, 8)}@ypf.test`;
  let photoId: string | undefined;
  if (withPhoto) {
    const [m] = await dbClient.db.insert(schema.Media).values({ externalId: `test-${randomUUID()}.jpg`, type: "PICTURE", width: 360, height: 360, size: 1000 }).returning();
    photoId = m.id;
    made.media.push(m.id);
  }
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Photo", lastName: "Test", email, profilePhotoId: photoId }).returning();
  made.constituents.push(c.id);
  const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: c.id, email, fullName: "Photo Test", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
  return { cookie, id: c.id };
}

describe("GET /core/me profile photo", () => {
  afterAll(async () => {
    for (const id of made.constituents) await dbClient.db.delete(schema.Constituents).where(eq(schema.Constituents.id, id));
    for (const id of made.media) await dbClient.db.delete(schema.Media).where(eq(schema.Media.id, id));
  });

  it("gives the photo's address when the person has one, and null when not", async () => {
    const withPhoto = await person(true);
    const without = await person(false);
    const a = await request(server).get("/api/v1/core/me").set("Cookie", withPhoto.cookie).expect(200);
    expect(typeof a.body.data.photoUrl).toBe("string");
    expect(a.body.data.photoUrl.length).toBeGreaterThan(10);
    const b = await request(server).get("/api/v1/core/me").set("Cookie", without.cookie).expect(200);
    expect(b.body.data.photoUrl).toBeNull();
  });

  it("GET /core/people/photos gives the photo address of the people asked about, and only those who have one", async () => {
    const withPhoto = await person(true);
    const without = await person(false);
    const asker = await person(false);
    const res = await request(server).get(`/api/v1/core/people/photos?ids=${withPhoto.id},${without.id},not-an-id,${randomUUID()}`).set("Cookie", asker.cookie).expect(200);
    expect(Object.keys(res.body.data)).toEqual([withPhoto.id]);
    expect(typeof res.body.data[withPhoto.id]).toBe("string");
    await request(server).get(`/api/v1/core/people/photos?ids=${withPhoto.id}`).expect(401);
  });
});
