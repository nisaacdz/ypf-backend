/**
 * Shared test factories for the YPF Studio integration tests (tests/integration/studio*.ts and their worlds):
 * people with a signed-in session, the HTTP clients, and the files and dates the tests upload and compare.
 *
 * Each test file is its own module graph, so the `made` list and `tag` here belong to that file alone.
 */
import { randomBytes, randomUUID } from "crypto";
import request from "supertest";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import type { Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { AuthSessions } from "@/modules/core/db/schema";
import { createSession, invalidateSessionCache, markMfaVerified } from "@/modules/core/identity/sessions";

export interface PersonOptions {
  /** Their two-step sign-in is older than the step-up window. */
  staleMfa?: boolean;
  /** No two-step sign-in at all. */
  mfa?: boolean;
  /** Role names put in the sign-in token (legacy roles, e.g. "ADMIN.SUPER_ADMIN"). */
  legacy?: string[];
  /** Global role assignments to insert for them. */
  grant?: string[];
}

export interface TestPerson {
  id: string;
  email: string;
  cookie: string;
  sid: string;
  name: string;
  actor: Actor & { type: "USER" };
}

/** The people and HTTP clients of one test file. `prefix` keeps the emails of different files apart. */
export function makeKit(prefix: string, lastSuffix: string) {
  const tag = randomUUID().slice(0, 8);
  const made: string[] = [];
  const sessions: string[] = [];

  async function person(label: string, opts: PersonOptions = {}): Promise<TestPerson> {
    const email = `${prefix}-${label}-${tag}@ypf.test`;
    const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: label, lastName: `${lastSuffix}${tag}`, email }).returning();
    made.push(c.id);
    for (const role of opts.grant ?? []) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
    const userId = randomUUID();
    const s = await createSession({ constituentId: c.id, userId });
    sessions.push(s.id);
    if (opts.mfa !== false) await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
    if (opts.staleMfa) {
      await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(AuthSessions.id, s.id));
      invalidateSessionCache(s.id);
    }
    const name = `${label} ${lastSuffix}${tag}`;
    const cookie = `access_token=${encodeData({ id: userId, constituentId: c.id, email, fullName: name, roles: opts.legacy ?? [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    return { id: c.id, email, cookie, sid: s.id, name, actor: { type: "USER", constituentId: c.id, email } };
  }

  /** The signed-in client of one person, for /api/v1/studio. */
  const api = (p: { cookie: string }) => ({
    get: (u: string) => request(server).get(`/api/v1/studio${u}`).set("Cookie", p.cookie),
    post: (u: string, b?: object) => request(server).post(`/api/v1/studio${u}`).set("Cookie", p.cookie).send(b ?? {}),
    put: (u: string, b?: object) => request(server).put(`/api/v1/studio${u}`).set("Cookie", p.cookie).send(b ?? {}),
    patch: (u: string, b?: object) => request(server).patch(`/api/v1/studio${u}`).set("Cookie", p.cookie).send(b ?? {}),
    del: (u: string) => request(server).delete(`/api/v1/studio${u}`).set("Cookie", p.cookie),
    /** A multipart upload: `file` (and `poster`), with the JSON `meta` field the library routes read. */
    up: (u: string, file: Buffer, meta: object, name = "photo.jpg", poster?: Buffer) => {
      const r = request(server).post(`/api/v1/studio${u}`).set("Cookie", p.cookie).attach("file", file, { filename: name }).field("meta", JSON.stringify(meta));
      return poster ? r.attach("poster", poster, { filename: "poster.jpg" }) : r;
    },
    /** A multipart upload with plain form fields (fonts, creative media). */
    form: (u: string, file: Buffer, filename: string, fields: Record<string, string> = {}) => {
      let r = request(server).post(`/api/v1/studio${u}`).set("Cookie", p.cookie);
      for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
      return r.attach("file", file, filename);
    },
  });

  /** The no-sign-in client, for /api/v1/studio-public. */
  const pub = {
    get: (u: string) => request(server).get(`/api/v1/studio-public${u}`),
    post: (u: string, b?: object) => request(server).post(`/api/v1/studio-public${u}`).send(b ?? {}),
    up: (u: string, file: Buffer, meta: object, name = "photo.jpg") => request(server).post(`/api/v1/studio-public${u}`).attach("file", file, { filename: name }).field("meta", JSON.stringify(meta)),
  };

  return { tag, made, sessions, person, api, pub };
}

/** Makes a person's two-step sign-in `ageMs` old. */
export const setMfaAge = async (sid: string, ageMs: number) => {
  await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: new Date(Date.now() - ageMs), lastSeenAt: new Date() }).where(eq(AuthSessions.id, sid));
  invalidateSessionCache(sid);
};

/** A photo no one has uploaded before: random pixels. */
export const photo = (w = 64, h = 48) => sharp(randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).jpeg().toBuffer();
export const png = () => sharp(randomBytes(40 * 40 * 3), { raw: { width: 40, height: 40, channels: 3 } }).png().toBuffer();
/** Enough of an MP4 for the type check (the server never decodes video). */
export const mp4 = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("mp42isom", "ascii"), randomBytes(64)]);
/** A drawn signature: any image of reasonable size will do. */
export const signature = () => sharp(randomBytes(120 * 60 * 3), { raw: { width: 120, height: 60, channels: 3 } }).png().toBuffer();

export const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
export const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
export const IN_2Y = inDays(700);
export const LONG_AGO = inDays(-30);

/** The database's own message when it refuses a write (the driver wraps it). */
export const refusedBy = async (write: PromiseLike<unknown>): Promise<string> => {
  try {
    await write;
  } catch (e) {
    return (e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
  }
  return "";
};

/** An animated GIF of `frames` frames (100 ms each, looping forever). */
export const animatedGif = (frames = 3, w = 24, h = 16) =>
  sharp(randomBytes(w * h * frames * 4), { raw: { width: w, height: h * frames, channels: 4, pageHeight: h } })
    .gif({ delay: Array(frames).fill(100), loop: 0 })
    .toBuffer();

/** The same GIF with a comment block (where cameras and editors leave notes) put in front of the first frame. */
export const withGifComment = (gif: Buffer, text: string): Buffer => {
  const gct = gif[10] & 0x80 ? 3 * 2 ** ((gif[10] & 7) + 1) : 0;
  const at = 13 + gct;
  return Buffer.concat([gif.subarray(0, at), Buffer.from([0x21, 0xfe, text.length]), Buffer.from(text, "ascii"), Buffer.from([0]), gif.subarray(at)]);
};

/** Enough of a WOFF2 file for the type check. */
export const woff2 = () => Buffer.concat([Buffer.from("wOF2"), Buffer.from([0, 1, 0, 0]), randomBytes(64)]);
