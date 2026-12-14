/**
 * Shared test factories for the YPF Pulse integration tests (tests/integration/pulse*.ts):
 * people with a signed-in session, the HTTP clients, and the files and dates the tests upload and compare.
 *
 * Each test file is its own module graph, so the `made` list and `tag` here belong to that file alone.
 */
import { randomUUID } from "crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import type { Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { AuthSessions } from "@/modules/core/db/schema";
import { createSession, invalidateSessionCache, markApprovalPinEntered, markMfaVerified } from "@/modules/core/identity/sessions";

export interface PersonOptions {
  /** Their two-step sign-in is older than the step-up window. */
  staleMfa?: boolean;
  /** No two-step sign-in at all. */
  mfa?: boolean;
  /** Role names put in the sign-in token (legacy roles, e.g. "ADMIN.SUPER_ADMIN"). */
  legacy?: string[];
  /**
   * Pulse confirms approvals with the personal approval PIN (like Finance and People). By default every
   * request this person makes carries a freshly entered PIN; `pin: false` is someone who never entered one.
   * A person with a stale two-step sign-in (or none) has no PIN either.
   */
  pin?: boolean;
  /** Global role assignments to insert for them. */
  grant?: string[];
}

export interface TestPerson {
  id: string;
  email: string;
  cookie: string;
  sid: string;
  /** True when each of their requests is made with a freshly entered approval PIN. */
  pin: boolean;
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
    const pin = opts.pin ?? (opts.mfa !== false && !opts.staleMfa);
    return { id: c.id, email, cookie, sid: s.id, pin, name, actor: { type: "USER", constituentId: c.id, email } };
  }

  /** The signed-in client of one person, for /api/v1/pulse. */
  const api = (p: { cookie: string; sid?: string; pin?: boolean }) => {
    /** The PIN covers one action, so it is entered again just before each request goes out. */
    const withPin = <T extends request.Test>(t: T): T => {
      if (!p.pin || !p.sid) return t;
      const sid = p.sid;
      const end = t.end.bind(t);
      t.end = ((cb: Parameters<typeof end>[0]) => {
        markApprovalPinEntered(dbClient.db, sid).then(() => end(cb), (e) => cb?.(e, undefined as never));
        return t;
      }) as typeof t.end;
      return t;
    };
    const at = (m: "get" | "post" | "put" | "patch" | "delete", u: string) => request(server)[m](`/api/v1/pulse${u}`).set("Cookie", p.cookie);
    return {
      get: (u: string) => withPin(at("get", u)),
      post: (u: string, b?: object) => withPin(at("post", u).send(b ?? {})),
      put: (u: string, b?: object) => withPin(at("put", u).send(b ?? {})),
      patch: (u: string, b?: object) => withPin(at("patch", u).send(b ?? {})),
      del: (u: string) => withPin(at("delete", u)),
    };
  };

  /** The no-sign-in client, for /api/v1/pulse-public. */
  const pub = {
    get: (u: string) => request(server).get(`/api/v1/pulse-public${u}`),
    post: (u: string, b?: object) => request(server).post(`/api/v1/pulse-public${u}`).send(b ?? {}),
  };

  return { tag, made, sessions, person, api, pub };
}

/** Makes a person's two-step sign-in `ageMs` old. */
export const setMfaAge = async (sid: string, ageMs: number) => {
  await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: new Date(Date.now() - ageMs), lastSeenAt: new Date() }).where(eq(AuthSessions.id, sid));
  invalidateSessionCache(sid);
};

export const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
export const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

/** The database's own message when it refuses a write (the driver wraps it). */
export const refusedBy = async (write: PromiseLike<unknown>): Promise<string> => {
  try {
    await write;
  } catch (e) {
    return (e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
  }
  return "";
};
