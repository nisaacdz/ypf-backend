/**
 * Enforcement: the in-memory deny-list the API consults before routing, and the sign-in throttle check.
 *
 * Rules of the road (pulse-management 06 §1, ADR-6):
 * - it never waits for the database on a request: it reads a copy refreshed every few seconds and on every change here;
 * - it FAILS OPEN: if the copy can't be loaded, nothing is blocked (and it keeps the last good copy if it has one);
 * - loopback, private and allow-listed addresses are never blocked, whatever the deny-list says;
 * - the client address is `req.ip`, so it follows the app's own `trust proxy` setting and never believes a raw X-Forwarded-For.
 */
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import schema from "@/db/schema";
import { PulseActions, PulseAllowlist, PulsePolicy } from "../../db/schema/security";
import { isPrivateAddress, netContains, normaliseIp, parseNet, type Net } from "./cidr";

interface Block {
  id: string;
  net: Net;
  expires: number;
}
interface State {
  blocks: Block[];
  allow: Net[];
  /** Lower-cased sign-in names (email and username) paused, with when each pause ends (0 = until lifted). */
  paused: Map<string, { until: number; why: "throttle" | "disabled" }>;
  killSwitch: boolean;
  loadedAt: number;
}

const TTL_MS = 8_000;
let state: State = { blocks: [], allow: [], paused: new Map(), killSwitch: false, loadedAt: 0 };
let loading: Promise<void> | null = null;

async function load(): Promise<State> {
  const db = dbClient.db;
  const now = new Date();
  const active = await db
    .select()
    .from(PulseActions)
    .where(and(isNull(PulseActions.liftedAt), inArray(PulseActions.mode, ["auto", "human"]), inArray(PulseActions.kind, ["ip_block", "signin_throttle", "disable_account"]), or(isNull(PulseActions.expiresAt), gt(PulseActions.expiresAt, now))));
  const allow = await db.select({ cidr: PulseAllowlist.cidr }).from(PulseAllowlist).where(isNull(PulseAllowlist.removedAt));
  const [policy] = await db.select({ kill: PulsePolicy.killSwitch }).from(PulsePolicy).where(eq(PulsePolicy.id, 1));
  const blocks: Block[] = [];
  const paused = new Map<string, { until: number; why: "throttle" | "disabled" }>();
  const accountSubjects: { subject: string; until: number; why: "throttle" | "disabled" }[] = [];
  for (const a of active) {
    const until = a.expiresAt ? a.expiresAt.getTime() : 0;
    if (a.kind === "ip_block") {
      const net = parseNet(a.subject);
      if (net) blocks.push({ id: a.id, net, expires: until });
    } else accountSubjects.push({ subject: a.subject.toLowerCase(), until, why: a.kind === "disable_account" ? "disabled" : "throttle" });
  }
  if (accountSubjects.length) {
    // A person signs in with their email or their username: pause both.
    const users = await db
      .select({ email: schema.Users.email, username: schema.Users.username })
      .from(schema.Users)
      .where(inArray(sql`lower(${schema.Users.email})`, accountSubjects.map((s) => s.subject)));
    for (const s of accountSubjects) {
      paused.set(s.subject, { until: s.until, why: s.why });
      const u = users.find((x) => x.email?.toLowerCase() === s.subject);
      if (u?.username) paused.set(u.username.toLowerCase(), { until: s.until, why: s.why });
    }
  }
  return { blocks, allow: allow.map((a) => parseNet(a.cidr)).filter((n): n is Net => !!n), paused, killSwitch: !!policy?.kill, loadedAt: Date.now() };
}

/** Reloads the copy now (called after every change here). Never throws: on failure the last good copy stays. */
export async function refreshEnforcement(): Promise<void> {
  if (loading) return loading;
  loading = load()
    .then((s) => void (state = s))
    .catch((err) => logger.warn({ err }, "Pulse enforcement could not reload; keeping the last copy (fails open)"))
    .finally(() => void (loading = null));
  return loading;
}

function fresh(): void {
  if (Date.now() - state.loadedAt > TTL_MS) void refreshEnforcement();
}

export function isAllowlisted(ip: string): boolean {
  return state.allow.some((n) => netContains(n, ip));
}

export interface BlockDecision {
  blocked: boolean;
  blockId?: string;
}
/** Is this client address blocked right now? Synchronous: reads the in-memory copy only. */
export function checkAddress(rawIp: string | undefined | null): BlockDecision {
  fresh();
  if (!rawIp) return { blocked: false };
  const ip = normaliseIp(rawIp);
  if (isPrivateAddress(ip) || isAllowlisted(ip)) return { blocked: false };
  const now = Date.now();
  const hit = state.blocks.find((b) => (b.expires === 0 || b.expires > now) && netContains(b.net, ip));
  return hit ? { blocked: true, blockId: hit.id } : { blocked: false };
}

/** Is automatic action paused by the kill switch (as last loaded)? */
export const killSwitchOn = (): boolean => state.killSwitch;

/** Can this sign-in name try to sign in? For the login and reset routes. */
export function signInStatus(identifier: string | undefined | null): { blocked: boolean; retryAfterSeconds?: number; why?: "throttle" | "disabled" } {
  fresh();
  const hit = identifier ? state.paused.get(identifier.trim().toLowerCase()) : undefined;
  if (!hit) return { blocked: false };
  const now = Date.now();
  if (hit.until !== 0 && hit.until <= now) return { blocked: false };
  return { blocked: true, why: hit.why, retryAfterSeconds: hit.until === 0 ? undefined : Math.ceil((hit.until - now) / 1000) };
}

/** For tests: forget the in-memory copy. */
export function resetEnforcementForTests(): void {
  state = { blocks: [], allow: [], paused: new Map(), killSwitch: false, loadedAt: 0 };
}
