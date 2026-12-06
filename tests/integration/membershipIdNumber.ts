/**
 * The membership form takes the Ghana Card number only, never a photo of the
 * card. The number is stored encrypted and shown to the reviewer in full.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import * as svc from "@/shared/services/applicationsService";
import { getFieldEncryptor } from "@/modules/core/crypto";
import { GhanaCardNumber } from "@/features/api/v1/applications/schemas";

vi.mock("@/shared/utils/email", async (orig) => ({
  ...(await orig<object>()),
  sendMembershipApplicationAcknowledgementEmail: vi.fn(async () => undefined),
}));

// A 1×1 PNG, enough to pass the photo checks.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("Membership form: Ghana Card number, no ID photo", () => {
  const tag = `mid-${Date.now()}`;
  const emails: string[] = [];
  let photoId = "";

  beforeAll(async () => {
    const [photo] = await dbClient.db
      .insert(schema.Media)
      .values({ externalId: `${tag}-photo`, type: "PICTURE", width: 1, height: 1, size: 1 })
      .returning({ id: schema.Media.id });
    photoId = photo.id;
  });

  afterAll(async () => {
    if (emails.length) {
      await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.email, emails));
    }
    await dbClient.db.delete(schema.Media).where(eq(schema.Media.id, photoId));
  });

  it("accepts the number typed loosely and stores it as printed", () => {
    expect(GhanaCardNumber.parse("gha 123456789 0")).toBe("GHA-123456789-0");
    expect(GhanaCardNumber.parse("GHA1234567890")).toBe("GHA-123456789-0");
    expect(GhanaCardNumber.parse(" GHA-123456789-0 ")).toBe("GHA-123456789-0");
    expect(GhanaCardNumber.safeParse("123456789").success).toBe(false);
    expect(GhanaCardNumber.safeParse("GHA-12345-0").success).toBe(false);
    expect(GhanaCardNumber.safeParse(undefined).success).toBe(false);
  });

  it("refuses a photo of an ID card", async () => {
    const res = await request(server)
      .post("/api/v1/applications/membership")
      .field("firstName", "Id")
      .field("email", `${tag}-upload@example.com`)
      .attach("passportPhoto", PNG, { filename: "me.png", contentType: "image/png" })
      .attach("nationalId", PNG, { filename: "card.png", contentType: "image/png" })
      .expect(400);
    expect(res.body.message).toMatch(/don't take photos of ID cards/);
  });

  it("asks for the number when it's missing", async () => {
    const res = await request(server)
      .post("/api/v1/applications/membership")
      .field("firstName", "Id")
      .field("lastName", "Test")
      .field("email", `${tag}-missing@example.com`)
      .field("phone", "0240000001")
      .field("dateOfBirth", "2000-01-01")
      .field("commitmentStatement", "Test")
      .field("willingToServe", "true")
      .attach("passportPhoto", PNG, { filename: "me.png", contentType: "image/png" })
      .expect(400);
    expect(JSON.stringify(res.body)).toMatch(/Ghana Card number/);
  });

  it("keeps the number encrypted and shows it to the reviewer", async () => {
    const email = `${tag}-ok@example.com`;
    emails.push(email);
    const sealed = await getFieldEncryptor().encrypt("GHA-123456789-0", svc.NATIONAL_ID_NUMBER_CONTEXT);
    const application = await svc.createMembershipApplication({
      constituent: {
        firstName: "Id",
        lastName: "Test",
        email,
        phone: "0240000002",
        dateOfBirth: new Date("2000-01-01"),
        profilePhotoId: photoId,
        nationalIdType: "ECOWASIDCARD",
        nationalIdNumberEnc: sealed,
      },
      commitmentStatement: "Test",
      willingToServe: true,
    });

    const [row] = await dbClient.db
      .select({ enc: schema.Constituents.nationalIdNumberEnc })
      .from(schema.Constituents)
      .where(eq(schema.Constituents.email, email));
    expect(row.enc).toMatch(/^enc:v1:/);
    expect(row.enc).not.toContain("123456789");

    const detail = await svc.getMembershipApplicationById(application.id);
    expect(detail?.applicant.nationalIdNumber).toBe("GHA-123456789-0");
    expect(detail).not.toHaveProperty("nationalIdDocument");
  });
});
