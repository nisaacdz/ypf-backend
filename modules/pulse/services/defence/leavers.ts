/**
 * Leaver checklists. When People records someone leaving (the `hr.employee.leaving` event) or a person in the
 * technical team starts one by hand, Pulse lists everything that person can still reach: their YPF app roles and
 * sign-ins (ended for real through core, with the PIN), their devices, and each outside admin account they hold
 * (ticked by hand). It closes when every item is done.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { revokeAllRoles, revokeAllSessions, subscribe, systemActor, type Actor, type RequestContext } from "@/modules/core/public";
import { PulseAdminAccounts, PulseDevices, PulseLeavers, type LeaverItem } from "../../db/schema/security";
import { SYSTEM, auditPulse, iso, namesOf, userId } from "./common";

type Row = typeof PulseLeavers.$inferSelect;
const today = () => new Date().toISOString().slice(0, 10);

const liveSessions = async (id: string) => (await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.auth_sessions WHERE constituent_id = ${id} AND revoked_at IS NULL AND expires_at > now()`))[0].n;
const activeRoles = async (id: string) => (await dbClient.db.execute<{ role: string }>(sql`SELECT role FROM core.role_assignments WHERE constituent_id = ${id} AND revoked_at IS NULL`)).map((r) => r.role);

/** Builds the checklist from what the person really holds right now. */
async function buildItems(personId: string): Promise<LeaverItem[]> {
  const [roles, accounts, devices] = await Promise.all([
    activeRoles(personId),
    dbClient.db.select().from(PulseAdminAccounts).where(sql`${personId}::uuid = ANY(${PulseAdminAccounts.holders})`),
    dbClient.db.select().from(PulseDevices).where(and(eq(PulseDevices.ownerId, personId), isNull(PulseDevices.removedAt), isNull(PulseDevices.lostAt))),
  ]);
  const item = (key: string, label: string, auto: LeaverItem["auto"] = null): LeaverItem => ({ key, label, auto, done: false, by: null, at: null });
  const items: LeaverItem[] = [item("roles", `YPF app roles (${roles.length ? roles.join(", ") : "none held"}): end them`, "roles"), item("sessions", "Sign them out of every YPF app", "sessions")];
  for (const a of accounts) items.push(item(`acct:${a.id}`, `${a.system}: remove as ${a.account}${a.holders.length === 1 ? " (they're the only holder: add someone else first)" : ""}`));
  const personal = devices.filter((d) => d.ownership === "personal");
  if (personal.length) items.push(item("devices", `Remove their ${personal.length} personal device${personal.length === 1 ? "" : "s"} from the register`, "devices"));
  for (const d of devices.filter((x) => x.ownership === "ypf")) items.push(item(`dev:${d.id}`, `${d.name}: returned and wiped`));
  if (accounts.length) items.push(item("keys", "Rotate shared keys and passwords they could see"));
  return items;
}

export async function addLeaver(actor: Actor | null, input: { personId: string; lastDay: string; title?: string }, source: "manual" | "people", request?: RequestContext): Promise<Row> {
  const [p] = await dbClient.db.select({ id: schema.Constituents.id, first: schema.Constituents.firstName, last: schema.Constituents.lastName }).from(schema.Constituents).where(eq(schema.Constituents.id, input.personId));
  if (!p) throw new ApiError("Choose someone from the YPF directory.", 422);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.lastDay)) throw new ApiError("Choose their last day.", 422);
  if (actor && userId(actor) === input.personId) throw new ApiError("You can't start your own leaver checklist.", 403, "SOD_SELF");
  const [open] = await dbClient.db.select({ id: PulseLeavers.id }).from(PulseLeavers).where(and(eq(PulseLeavers.personId, p.id), isNull(PulseLeavers.closedAt)));
  if (open) throw new ApiError(`${p.first} ${p.last} already has an open checklist.`, 409);
  const items = await buildItems(p.id);
  const [row] = await dbClient.db.insert(PulseLeavers).values({ personId: p.id, title: input.title ?? "", lastDay: input.lastDay, items, source, createdBy: actor ? userId(actor) : null }).returning();
  await auditPulse(dbClient.db, actor ?? SYSTEM, "leaver.added", { type: "leaver", id: row.id }, { metadata: { person: p.id, lastDay: input.lastDay, items: items.length, source }, request });
  return row;
}

/** What the system can see for itself (roles gone, sessions gone) is ticked by "system". Returns the rows, refreshed. */
async function refresh(rows: Row[]): Promise<Row[]> {
  const out: Row[] = [];
  for (const r of rows) {
    if (r.closedAt) { out.push(r); continue; }
    let changed = false;
    const items = [...r.items];
    for (const i of items) {
      if (i.done) continue;
      const gone = i.key === "roles" ? (await activeRoles(r.personId)).length === 0 : i.key === "sessions" ? (await liveSessions(r.personId)) === 0 : false;
      if (gone) { Object.assign(i, { done: true, by: "system", at: new Date().toISOString() }); changed = true; }
    }
    if (changed) {
      const closed = items.every((i) => i.done);
      const [u] = await dbClient.db.update(PulseLeavers).set({ items, closedAt: closed ? new Date() : null }).where(eq(PulseLeavers.id, r.id)).returning();
      out.push(u);
    } else out.push(r);
  }
  return out;
}

export interface LeaverView {
  id: string;
  personId: string;
  person: string;
  title: string;
  lastDay: string;
  source: string;
  items: { label: string; done: boolean; by: string | null; at: string | null; auto: LeaverItem["auto"] }[];
  closedAt: string | null;
}

export async function listLeavers(): Promise<{ leavers: LeaverView[]; people: Record<string, string> }> {
  const rows = await refresh(await dbClient.db.select().from(PulseLeavers).orderBy(desc(PulseLeavers.createdAt)).limit(100));
  const people = await namesOf([...rows.map((r) => r.personId), ...rows.flatMap((r) => r.items.map((i) => (i.by && i.by !== "system" ? i.by : null)))]);
  return { leavers: rows.map((r) => ({ id: r.id, personId: r.personId, person: people[r.personId] ?? "Someone", title: r.title, lastDay: r.lastDay, source: r.source, items: r.items.map(({ label, done, by, at, auto }) => ({ label, done, by, at, auto })), closedAt: iso(r.closedAt) })), people };
}

/** Ticks (or unticks) one item. Automatic items really end access, through core, and are a one-way door. */
export async function tickLeaver(actor: Actor, id: string, index: number, done: boolean, canHigh: boolean, request?: RequestContext): Promise<void> {
  const [row] = await dbClient.db.select().from(PulseLeavers).where(eq(PulseLeavers.id, id));
  if (!row) throw new ApiError("Checklist not found", 404);
  const item = row.items[index];
  if (!item) throw new ApiError("That item isn't on the checklist.", 404);
  if (item.auto && !done) throw new ApiError("Access that has been ended can't be un-ticked here.", 409);
  if (item.done === done) return;
  if (item.auto && !canHigh) throw new ApiError("Ending someone's access needs the lead or an on-call responder, with their PIN.", 403);
  const personId = row.personId;
  await dbClient.db.transaction(async (tx) => {
    if (item.auto === "roles") await revokeAllRoles(tx, personId, `Leaver checklist: last day ${row.lastDay}`, actor);
    if (item.auto === "sessions") await revokeAllSessions(tx, personId, "Leaver checklist", actor, { request });
    if (item.auto === "devices") await tx.update(PulseDevices).set({ removedAt: new Date() }).where(and(eq(PulseDevices.ownerId, personId), eq(PulseDevices.ownership, "personal"), isNull(PulseDevices.removedAt)));
    const items = row.items.map((x, i) => (i === index ? { ...x, done, by: done ? userId(actor) : null, at: done ? new Date().toISOString() : null } : x));
    const closed = items.every((x) => x.done);
    await tx.update(PulseLeavers).set({ items, closedAt: closed ? new Date() : null }).where(eq(PulseLeavers.id, id));
    await auditPulse(tx, actor, "leaver.item", { type: "leaver", id }, { metadata: { person: personId, item: item.key, done, auto: item.auto }, request });
  });
}

let subscribed = false;
/** People's "leaving" event starts a checklist. Safe to call twice. */
export function subscribeToLeavers(): void {
  if (subscribed) return;
  subscribed = true;
  subscribe<{ constituentId: string; lastDay: string; title?: string }>("hr.employee.leaving", "pulse.leaver-checklist", async (event) => {
    const p = event.payload;
    if (!p.constituentId || !p.lastDay) return;
    try {
      await addLeaver(systemActor("pulse"), { personId: p.constituentId, lastDay: p.lastDay, title: p.title }, "people");
    } catch (err) {
      // "already has an open checklist" is fine (the event may be delivered twice).
      if ((err as { statusCode?: number }).statusCode !== 409) logger.warn({ err }, "Pulse could not start a leaver checklist");
    }
  });
}

/** Open checklists whose last day is today or past, for the lead's list. */
export async function dueLeavers(): Promise<{ id: string; person: string; lastDay: string; open: number }[]> {
  const { leavers, people } = await listLeavers();
  void people;
  return leavers.filter((l) => !l.closedAt && l.lastDay <= today()).map((l) => ({ id: l.id, person: l.person, lastDay: l.lastDay, open: l.items.filter((i) => !i.done).length }));
}
