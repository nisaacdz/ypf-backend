/**
 * Staff devices. Each person registers the phones and laptops they use for YPF work from their own app's
 * "My devices" page, answers a five-question security check every 90 days, and can report a device lost from
 * another device. The technical team sees the register and its compliance, reminds people, and can sign a lost
 * device out of every YPF app (its linked sessions, through core's session revoke, one by one and audited).
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { sendEmail } from "@/shared/utils/email";
import { revokeSession, type Actor, type RequestContext } from "@/modules/core/public";
import { PulseDeviceChecks, PulseDeviceSessions, PulseDevices } from "../../db/schema/security";
import { DAY, auditPulse, iso, namesOf, userId } from "./common";
import { raiseAlertRecord } from "./alerts";
import { recordHumanAction } from "./blocks";

type DeviceRow = typeof PulseDevices.$inferSelect;
export type DeviceKind = "laptop" | "phone" | "tablet";
export const CHECK_VALID_DAYS = 90;

/** The self-check, in the words people see. The front ends show the same questions with where to find each setting. */
export const questionsFor = (kind: DeviceKind): Record<string, string> => {
  const phone = kind !== "laptop";
  return {
    updates: "Updates install automatically, and it's on the latest version",
    lock: phone ? "It has a screen lock (PIN, password, fingerprint or face)" : "It asks for a password when it wakes up",
    encryption: phone ? "Its storage is encrypted (on by default with a screen lock)" : "Disk encryption is on",
    jailbreak: phone ? "It isn't jailbroken or rooted" : "Only you (and IT) can sign in to it",
    find: "Find my device is on, so it can be located or wiped",
  };
};

export interface RegisterInput {
  name: string;
  kind: DeviceKind;
  os: string;
  osVersion?: string;
  ownership: "ypf" | "personal";
  apps?: string[];
}

const state = async (deviceIds: string[]) => {
  if (!deviceIds.length) return new Map<string, typeof PulseDeviceChecks.$inferSelect>();
  const checks = await dbClient.db.select().from(PulseDeviceChecks).where(inArray(PulseDeviceChecks.deviceId, deviceIds)).orderBy(desc(PulseDeviceChecks.at));
  const latest = new Map<string, typeof PulseDeviceChecks.$inferSelect>();
  for (const c of checks) if (!latest.has(c.deviceId)) latest.set(c.deviceId, c);
  return latest;
};

const checkView = (c?: typeof PulseDeviceChecks.$inferSelect) => (c ? { at: c.at.toISOString(), passed: c.passed, expiresAt: c.expiresAt.toISOString(), failed: c.failed } : null);

/** What the apps' "My devices" page shows. `thisDevice` is the device the caller is signed in from. */
export interface MyDevice {
  id: string;
  ownerId: string;
  name: string;
  kind: DeviceKind;
  os: string;
  ownership: "ypf" | "personal";
  addedAt: string;
  lastSeen: string;
  check: ReturnType<typeof checkView>;
  lostAt: string | null;
  thisDevice: boolean;
}

async function linkedTo(sessionId: string | null | undefined): Promise<Set<string>> {
  if (!sessionId) return new Set();
  const rows = await dbClient.db.select({ id: PulseDeviceSessions.deviceId }).from(PulseDeviceSessions).where(eq(PulseDeviceSessions.sessionId, sessionId));
  return new Set(rows.map((r) => r.id));
}

export async function myDevices(owner: string, sessionId?: string | null): Promise<MyDevice[]> {
  const rows = await dbClient.db.select().from(PulseDevices).where(and(eq(PulseDevices.ownerId, owner), isNull(PulseDevices.removedAt))).orderBy(desc(PulseDevices.lastSeenAt));
  const [checks, here] = await Promise.all([state(rows.map((r) => r.id)), linkedTo(sessionId)]);
  return rows
    .map((d) => ({ id: d.id, ownerId: d.ownerId, name: d.name, kind: d.kind as DeviceKind, os: d.os, ownership: d.ownership as MyDevice["ownership"], addedAt: d.addedAt.toISOString(), lastSeen: d.lastSeenAt.toISOString(), check: checkView(checks.get(d.id)), lostAt: iso(d.lostAt), thisDevice: here.has(d.id) }))
    .sort((a, b) => Number(b.thisDevice) - Number(a.thisDevice));
}

async function mine(owner: string, id: string): Promise<DeviceRow> {
  const [d] = await dbClient.db.select().from(PulseDevices).where(and(eq(PulseDevices.id, id), eq(PulseDevices.ownerId, owner), isNull(PulseDevices.removedAt)));
  if (!d) throw new ApiError("Device not found", 404);
  return d;
}

const link = (deviceId: string, sessionId: string | null | undefined) => (sessionId ? dbClient.db.insert(PulseDeviceSessions).values({ deviceId, sessionId }).onConflictDoNothing() : Promise.resolve());

export async function registerDevice(actor: Actor & { type: "USER" }, input: RegisterInput, ctx: { sessionId?: string | null; userAgent?: string | null; ip?: string | null }, request?: RequestContext): Promise<MyDevice> {
  const name = input.name.trim();
  if (name.length < 2) throw new ApiError("Give it a name you'll recognise, like \"My work laptop\".", 422);
  const [count] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(PulseDevices).where(and(eq(PulseDevices.ownerId, actor.constituentId), isNull(PulseDevices.removedAt)));
  if (count.n >= 20) throw new ApiError("That's a lot of devices. Remove the ones you no longer use first.", 409);
  const [d] = await dbClient.db.insert(PulseDevices).values({ ownerId: actor.constituentId, name, kind: input.kind, os: input.os.trim(), osVersion: input.osVersion?.trim() ?? "", ownership: input.ownership, apps: input.apps ?? [], userAgent: ctx.userAgent?.slice(0, 300) ?? null, lastIp: ctx.ip ?? null }).returning();
  await link(d.id, ctx.sessionId);
  await auditPulse(dbClient.db, actor, "device.registered", { type: "device", id: d.id }, { metadata: { kind: d.kind, os: d.os, ownership: d.ownership }, request });
  return (await myDevices(actor.constituentId, ctx.sessionId)).find((x) => x.id === d.id)!;
}

/** The app says "this device is still in use": refreshes last seen and ties the current session to the device. */
export async function touchDevice(actor: Actor & { type: "USER" }, id: string, ctx: { sessionId?: string | null; ip?: string | null }): Promise<void> {
  const d = await mine(actor.constituentId, id);
  if (d.lostAt) throw new ApiError("This device was reported lost.", 409);
  await dbClient.db.update(PulseDevices).set({ lastSeenAt: new Date(), lastIp: ctx.ip ?? d.lastIp }).where(eq(PulseDevices.id, id));
  await link(id, ctx.sessionId);
}

export async function submitCheck(actor: Actor & { type: "USER" }, id: string, answers: Record<string, boolean>, sessionId?: string | null, request?: RequestContext): Promise<MyDevice> {
  const d = await mine(actor.constituentId, id);
  if (d.lostAt) throw new ApiError("This device was reported lost.", 409);
  const qs = questionsFor(d.kind as DeviceKind);
  const missing = Object.keys(qs).filter((k) => typeof answers[k] !== "boolean");
  if (missing.length) throw new ApiError("Answer every question.", 422);
  const failed = Object.entries(qs).filter(([k]) => !answers[k]).map(([, text]) => text);
  await dbClient.db.insert(PulseDeviceChecks).values({ deviceId: id, answers, passed: failed.length === 0, failed, expiresAt: new Date(Date.now() + CHECK_VALID_DAYS * DAY) });
  await dbClient.db.update(PulseDevices).set({ lastSeenAt: new Date() }).where(eq(PulseDevices.id, id));
  await auditPulse(dbClient.db, actor, "device.checked", { type: "device", id }, { metadata: { passed: failed.length === 0, failed: failed.length }, request });
  return (await myDevices(actor.constituentId, sessionId)).find((x) => x.id === id)!;
}

export async function removeDevice(actor: Actor & { type: "USER" }, id: string, request?: RequestContext): Promise<void> {
  const d = await mine(actor.constituentId, id);
  await dbClient.db.update(PulseDevices).set({ removedAt: new Date() }).where(eq(PulseDevices.id, d.id));
  await auditPulse(dbClient.db, actor, "device.removed", { type: "device", id }, { request });
}

/** Ends every live session tied to the device: the ones it signed in with, and the owner's sessions with its exact browser signature. */
async function sessionsOf(d: DeviceRow, except?: string | null): Promise<string[]> {
  const linked = await dbClient.db.select({ id: PulseDeviceSessions.sessionId }).from(PulseDeviceSessions).where(eq(PulseDeviceSessions.deviceId, d.id));
  const ids = new Set(linked.map((l) => l.id));
  if (d.userAgent) {
    const same = await dbClient.db.execute<{ id: string }>(sql`SELECT id FROM core.auth_sessions WHERE constituent_id = ${d.ownerId} AND revoked_at IS NULL AND expires_at > now() AND user_agent = ${d.userAgent}`);
    for (const r of same) ids.add(r.id);
  }
  if (except) ids.delete(except);
  return [...ids];
}

async function loseDevice(d: DeviceRow, actor: Actor, reason: string, except: string | null, request?: RequestContext): Promise<number> {
  if (d.lostAt) throw new ApiError("That device is already marked lost.", 409);
  let revoked = 0;
  for (const sid of await sessionsOf(d, except)) if (await revokeSession(sid, `Device reported lost: ${reason}`, actor, request)) revoked++;
  await dbClient.db.update(PulseDevices).set({ lostAt: new Date(), lostBy: userId(actor), lostReason: reason }).where(eq(PulseDevices.id, d.id));
  const owner = (await namesOf([d.ownerId]))[d.ownerId] ?? "someone";
  await recordHumanAction({ kind: "revoke_device", subject: `${d.name} (${owner})`, reason, actor });
  await auditPulse(dbClient.db, actor, "device.lost", { type: "device", id: d.id }, { metadata: { owner: d.ownerId, sessionsRevoked: revoked }, reason, request });
  await raiseAlertRecord({ kind: "device", severity: "high", title: `Device reported lost: ${d.name}`, detail: `${owner}'s ${d.kind} was reported lost (${reason}). ${revoked} sign-in${revoked === 1 ? "" : "s"} ended. Check for sign-ins from new places in the next days.`, subject: { type: "device", id: d.id }, dedupeKey: `device:lost:${d.id}` });
  const [c] = await dbClient.db.select({ email: schema.Constituents.email }).from(schema.Constituents).where(eq(schema.Constituents.id, d.ownerId));
  if (c?.email) await sendEmail(c.email, `${d.name} was signed out of every YPF app`, "<p>It was reported lost. Sign in again on a trusted device, and change your password if you think it was taken.</p>").catch((err) => logger.warn({ err }, "device lost email failed"));
  return revoked;
}

/** The owner reports a device lost from another device. */
export async function reportLostByOwner(actor: Actor & { type: "USER" }, id: string, sessionId: string | null | undefined, request?: RequestContext): Promise<void> {
  const d = await mine(actor.constituentId, id);
  if ((await linkedTo(sessionId)).has(id)) throw new ApiError("You're using this device now. Report it lost from another device, or call the technical team.", 409);
  await loseDevice(d, actor, "Reported lost by its owner", sessionId ?? null, request);
}

/** The technical team signs a device out everywhere (the route demands the PIN). */
export async function markLostByTeam(actor: Actor, id: string, reason: string, request?: RequestContext): Promise<number> {
  const [d] = await dbClient.db.select().from(PulseDevices).where(eq(PulseDevices.id, id));
  if (!d || d.removedAt) throw new ApiError("Device not found", 404);
  return loseDevice(d, actor, reason.trim() || "Reported lost", null, request);
}

export interface DeviceView {
  id: string;
  owner: string;
  name: string;
  kind: DeviceKind;
  os: string;
  osVersion: string;
  ownership: "ypf" | "personal";
  apps: string[];
  lastSeen: string;
  check: ReturnType<typeof checkView>;
  lostAt: string | null;
}

export async function listDevices(): Promise<{ devices: DeviceView[]; people: Record<string, string>; compliance: Compliance }> {
  const rows = await dbClient.db.select().from(PulseDevices).where(isNull(PulseDevices.removedAt)).orderBy(desc(PulseDevices.lastSeenAt));
  const checks = await state(rows.map((r) => r.id));
  const devices = rows.map((d): DeviceView => ({ id: d.id, owner: d.ownerId, name: d.name, kind: d.kind as DeviceKind, os: d.os, osVersion: d.osVersion, ownership: d.ownership as DeviceView["ownership"], apps: d.apps, lastSeen: d.lastSeenAt.toISOString(), check: checkView(checks.get(d.id)), lostAt: iso(d.lostAt) }));
  return { devices, people: await namesOf(rows.map((r) => r.ownerId)), compliance: complianceOf(devices) };
}

export interface Compliance {
  total: number;
  passing: number;
  failing: number;
  unchecked: number;
  expired: number;
  /** Whole percent of devices that are not lost and hold a passing, unexpired check. 100 when there are none. */
  score: number;
}
export function complianceOf(devices: DeviceView[]): Compliance {
  const live = devices.filter((d) => !d.lostAt);
  const now = Date.now();
  const passing = live.filter((d) => d.check?.passed && Date.parse(d.check.expiresAt) > now).length;
  const unchecked = live.filter((d) => !d.check).length;
  const expired = live.filter((d) => d.check && Date.parse(d.check.expiresAt) <= now).length;
  const failing = live.filter((d) => d.check && !d.check.passed && Date.parse(d.check.expiresAt) > now).length;
  return { total: live.length, passing, failing, unchecked, expired, score: live.length ? Math.round((passing / live.length) * 100) : 100 };
}
export const deviceCompliance = async (): Promise<Compliance> => (await listDevices()).compliance;

/** Reminds the owner by email to run (or redo) the check. At most one reminder a day per device. */
export async function remindDevice(actor: Actor, id: string, request?: RequestContext): Promise<void> {
  const [d] = await dbClient.db.select().from(PulseDevices).where(eq(PulseDevices.id, id));
  if (!d || d.removedAt) throw new ApiError("Device not found", 404);
  if (d.lastRemindedAt && Date.now() - d.lastRemindedAt.getTime() < DAY) throw new ApiError("They were reminded in the last 24 hours.", 429);
  const [c] = await dbClient.db.select({ email: schema.Constituents.email }).from(schema.Constituents).where(eq(schema.Constituents.id, d.ownerId));
  if (!c?.email) throw new ApiError("They have no email address on file.", 409);
  const checks = await state([id]);
  const failed = checks.get(id)?.failed ?? [];
  await sendEmail(c.email, `Please check your ${d.kind}: ${d.name}`, `<p>${failed.length ? `Its last check found: ${failed.join("; ")}.` : "Its security check is due."} Open <strong>Settings → Security → My devices</strong> in your YPF app and answer the five questions. It takes a minute.</p>`);
  await dbClient.db.update(PulseDevices).set({ lastRemindedAt: new Date() }).where(eq(PulseDevices.id, id));
  await auditPulse(dbClient.db, actor, "device.reminded", { type: "device", id }, { request });
}
