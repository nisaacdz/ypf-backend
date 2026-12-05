/**
 * Membership card verification.
 *
 * The QR code on a member's card is a link to the UMS verify page carrying a
 * signed token: the member's public ID plus an HMAC over it. Without the
 * server's key nobody can make a valid token, so a fake card fails, and nobody
 * can look people up by guessing IDs. The token never expires (printed cards
 * keep working); what the verify page shows is read live, so a membership that
 * ends or lapses shows as not valid straight away, whatever the card says.
 *
 * The verify page is public (anyone at an event can scan with a phone camera)
 * and shows only what a door check needs: name, photo, membership ID, status
 * and dates.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import variables from "@/configs/env";
import schema from "@/db/schema";
import { generateSignedMediaUrl } from "@/shared/utils/files";

const VERSION = "1";
const SIG_BYTES = 16;

/** A key used only for card tokens, derived from the server secret. */
function cardKey(): Buffer {
  return createHmac("sha256", variables.security.jwtSecret).update("ypf.member_card.v1").digest();
}

const sign = (publicId: string) => createHmac("sha256", cardKey()).update(`${VERSION}:${publicId.toUpperCase()}`).digest().subarray(0, SIG_BYTES).toString("base64url");

/** The token for a member's card: `<version>.<publicId>.<signature>`, safe in a URL. */
export function cardToken(publicId: string): string {
  return `${VERSION}.${publicId.toUpperCase()}.${sign(publicId)}`;
}

/** The public ID inside a genuine token, or null for anything forged or malformed. */
export function readCardToken(token: string): string | null {
  const m = /^(\d+)\.(YPF-\d{4}-[A-Z0-9]{4,12})\.([A-Za-z0-9_-]{10,40})$/i.exec(token.trim());
  if (!m || m[1] !== VERSION) return null;
  const expected = Buffer.from(sign(m[2]));
  const given = Buffer.from(m[3]);
  return expected.length === given.length && timingSafeEqual(expected, given) ? m[2].toUpperCase() : null;
}

export type CardCheck =
  | { result: "invalid"; message: string }
  | {
      result: "valid" | "expired" | "inactive" | "not_member";
      message: string;
      member: { name: string; membershipId: string; photoUrl: string | null; memberSince: string | null; validUntil: string | null; status: string | null };
      checkedAt: string;
    };

/** Same rule the card prints: valid for a year from the start of the current membership. */
function validUntilOf(startedAt: Date): Date {
  const d = new Date(startedAt);
  d.setFullYear(d.getFullYear() + 1);
  return d;
}

export async function checkCard(token: string, now = new Date()): Promise<CardCheck> {
  const publicId = readCardToken(token);
  if (!publicId) return { result: "invalid", message: "This isn't a genuine YPF Africa membership card." };

  const [person] = await dbClient.db
    .select({
      id: schema.Constituents.id,
      firstName: schema.Constituents.firstName,
      lastName: schema.Constituents.lastName,
      preferredName: schema.Constituents.preferredName,
      publicId: schema.Constituents.publicId,
      photoExternalId: schema.Media.externalId,
    })
    .from(schema.Constituents)
    .leftJoin(schema.Media, eq(schema.Media.id, schema.Constituents.profilePhotoId))
    .where(sql`upper(${schema.Constituents.publicId}) = ${publicId}`);
  if (!person) return { result: "invalid", message: "This card doesn't match any YPF Africa member." };

  const [user] = await dbClient.db.select({ avatarUrl: schema.Users.avatarUrl }).from(schema.Users).where(eq(schema.Users.constituentId, person.id)).limit(1);
  const [membership] = await dbClient.db
    .select()
    .from(schema.Members)
    .where(and(eq(schema.Members.constituentId, person.id)))
    .orderBy(desc(schema.Members.startedAt))
    .limit(1);

  const photoUrl = user?.avatarUrl || (person.photoExternalId ? generateSignedMediaUrl(person.photoExternalId, { expireSeconds: 10 * 60, resolution: 300 }) : null);
  const validUntil = membership ? validUntilOf(membership.startedAt) : null;
  const member = {
    name: `${person.preferredName || person.firstName} ${person.lastName}`.trim(),
    membershipId: person.publicId.toUpperCase(),
    photoUrl,
    memberSince: membership?.startedAt.toISOString() ?? null,
    validUntil: validUntil?.toISOString() ?? null,
    status: membership?.status ?? null,
  };
  const base = { member, checkedAt: now.toISOString() };

  if (!membership) return { ...base, result: "not_member", message: "This person isn't a YPF Africa member." };
  if (membership.endedAt && membership.endedAt <= now) return { ...base, result: "inactive", message: "This membership has ended." };
  if (membership.status !== "ACTIVE") return { ...base, result: "inactive", message: `This membership is ${membership.status.toLowerCase()}.` };
  if (validUntil && validUntil < now) return { ...base, result: "expired", message: "This membership has expired." };
  return { ...base, result: "valid", message: "Active YPF Africa member." };
}

/** The signed token for the signed-in person's own card, or null if they have no public ID. */
export async function myCardToken(constituentId: string): Promise<string | null> {
  const [c] = await dbClient.db.select({ publicId: schema.Constituents.publicId }).from(schema.Constituents).where(eq(schema.Constituents.id, constituentId));
  return c?.publicId ? cardToken(c.publicId) : null;
}
