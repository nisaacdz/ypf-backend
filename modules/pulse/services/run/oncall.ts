/**
 * On-call rota (a primary and a backup for each week, Monday to Sunday) and runbooks.
 *
 * `onCallFor(date)` and `escalationChain(date)` are the contract with the security area's alert routing:
 * level 1 (the primary) is told at once, level 2 (the backup) if nobody acknowledges within 15 minutes,
 * level 3 (the lead(s)) after 30 minutes.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { activeRoleHolders } from "@/modules/core/public";
import { PulseOncall, PulseRunbooks } from "../../db/schema";
import { PulseRoles } from "../../policies";
import { auditPulse, DAY, namesOf, notFound, rows, slugify, type Caller } from "./common";


export const ESCALATE_TO_BACKUP_MIN = 15;
export const ESCALATE_TO_LEAD_MIN = 30;

/** The Monday (UTC date, YYYY-MM-DD) of the week containing `d`. */
export function weekStartOf(d: Date): string {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}

export interface OnCall { weekStart: string; primary: string | null; backup: string | null }
export async function onCallFor(date: Date = new Date()): Promise<OnCall> {
  const ws = weekStartOf(date);
  const [w] = await dbClient.db.select().from(PulseOncall).where(eq(PulseOncall.weekStart, ws));
  return { weekStart: ws, primary: w?.primaryId ?? null, backup: w?.backupId ?? null };
}

export interface EscalationStep { level: 1 | 2 | 3; role: "primary" | "backup" | "lead"; people: string[]; afterMinutes: number }
export async function escalationChain(date: Date = new Date()): Promise<EscalationStep[]> {
  const w = await onCallFor(date);
  const leads = await activeRoleHolders(PulseRoles.LEAD);
  return [
    { level: 1, role: "primary", people: w.primary ? [w.primary] : [], afterMinutes: 0 },
    { level: 2, role: "backup", people: w.backup ? [w.backup] : [], afterMinutes: ESCALATE_TO_BACKUP_MIN },
    { level: 3, role: "lead", people: leads.filter((l) => l !== w.primary && l !== w.backup), afterMinutes: ESCALATE_TO_LEAD_MIN },
  ];
}

export async function oncallWeeks(): Promise<(OnCall & { past: boolean })[]> {
  const first = new Date(Date.now() - 7 * DAY);
  const saved = await dbClient.db.select().from(PulseOncall).where(gte(PulseOncall.weekStart, weekStartOf(first)));
  const out: (OnCall & { past: boolean })[] = [];
  for (let i = 0; i < 10; i++) {
    const ws = weekStartOf(new Date(first.getTime() + i * 7 * DAY));
    const w = saved.find((s) => s.weekStart === ws);
    out.push({ weekStart: ws, primary: w?.primaryId ?? null, backup: w?.backupId ?? null, past: Date.parse(ws) + 7 * DAY <= Date.now() });
  }
  return out;
}

export const WeekInput = z.object({ weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), primary: z.uuid(), backup: z.uuid() });
export async function setWeek(caller: Caller, input: z.infer<typeof WeekInput>): Promise<void> {
  if (weekStartOf(new Date(`${input.weekStart}T00:00:00Z`)) !== input.weekStart) throw new ApiError("A week starts on a Monday", 422);
  if (Date.parse(input.weekStart) + 7 * DAY <= Date.now()) throw new ApiError("That week is over", 422);
  if (input.primary === input.backup) throw new ApiError("Primary and backup must be different people", 422);
  const team = new Set((await Promise.all(Object.values(PulseRoles).filter((r) => r !== PulseRoles.BOARD_VIEWER).map((r) => activeRoleHolders(r)))).flat());
  for (const id of [input.primary, input.backup]) if (!team.has(id)) throw new ApiError("Both people must hold a Pulse role (lead, analyst, engineer or responder).", 422, "NOT_TECHNICAL");
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(PulseOncall).values({ weekStart: input.weekStart, primaryId: input.primary, backupId: input.backup, updatedBy: caller.constituentId ?? null })
      .onConflictDoUpdate({ target: PulseOncall.weekStart, set: { primaryId: input.primary, backupId: input.backup, updatedBy: caller.constituentId ?? null, updatedAt: new Date() } });
    await auditPulse(tx, caller, "oncall.set", { type: "oncall_week", id: input.weekStart }, { primary: input.primary, backup: input.backup });
  });
}

/** Staff who hold a Pulse role, for pickers and for showing names. */
export async function team() {
  const found = await Promise.all(Object.values(PulseRoles).map(async (r) => [r, await activeRoleHolders(r)] as const));
  const byPerson = new Map<string, string[]>();
  for (const [role, ids] of found) for (const id of ids) byPerson.set(id, [...(byPerson.get(id) ?? []), role]);
  const names = await namesOf([...byPerson.keys()]);
  const emails = byPerson.size ? await rows<{ id: string; email: string }>(sql`SELECT id, email FROM core.constituents WHERE id IN (${sql.join([...byPerson.keys()].map((i) => sql`${i}::uuid`), sql`, `)})`) : [];
  return [...byPerson.entries()].map(([id, roles]) => ({ id, name: names[id] ?? "Someone", email: emails.find((e) => e.id === id)?.email ?? "", roles })).sort((a, b) => a.name.localeCompare(b.name));
}

// ── Runbooks ────────────────────────────────────────────────────────────────
export const RunbookInput = z.object({ slug: z.string().trim().max(60).default(""), title: z.string().trim().min(4, "Add a title").max(120), steps: z.array(z.string().trim().max(500)).max(40), services: z.array(z.string().trim().max(60)).max(20).default([]) })
  .transform((v) => ({ ...v, steps: v.steps.filter(Boolean) }))
  .refine((v) => v.steps.length > 0, { message: "Add at least one step", path: ["steps"] });
export interface RunbookDto { slug: string; title: string; services: string[]; steps: string[]; updatedBy: string; updatedAt: string }
const rdto = (r: typeof PulseRunbooks.$inferSelect): RunbookDto => ({ slug: r.slug, title: r.title, services: r.serviceKeys, steps: r.steps, updatedBy: r.updatedBy ?? "", updatedAt: r.updatedAt.toISOString() });

export async function listRunbooks(): Promise<RunbookDto[]> {
  return (await dbClient.db.select().from(PulseRunbooks).orderBy(PulseRunbooks.title)).map(rdto);
}
export async function getRunbook(slug: string): Promise<RunbookDto> {
  const [r] = await dbClient.db.select().from(PulseRunbooks).where(eq(PulseRunbooks.slug, slug));
  if (!r) throw notFound("Runbook");
  return rdto(r);
}
export async function saveRunbook(caller: Caller, input: z.infer<typeof RunbookInput>): Promise<RunbookDto> {
  return dbClient.db.transaction(async (tx) => {
    const by = caller.constituentId ?? null;
    let slug = input.slug;
    const [cur] = slug ? await tx.select().from(PulseRunbooks).where(eq(PulseRunbooks.slug, slug)) : [];
    if (slug && !cur) throw notFound("Runbook");
    if (!slug) {
      const base = slugify(input.title) || "runbook";
      slug = base;
      for (let i = 2; (await tx.select({ s: PulseRunbooks.slug }).from(PulseRunbooks).where(and(eq(PulseRunbooks.slug, slug)))).length; i++) slug = `${base}-${i}`;
    }
    const [r] = cur
      ? await tx.update(PulseRunbooks).set({ title: input.title, steps: input.steps, serviceKeys: input.services, updatedBy: by, updatedAt: new Date() }).where(eq(PulseRunbooks.slug, slug)).returning()
      : await tx.insert(PulseRunbooks).values({ slug, title: input.title, steps: input.steps, serviceKeys: input.services, updatedBy: by }).returning();
    await auditPulse(tx, caller, cur ? "runbook.updated" : "runbook.created", { type: "runbook", id: slug }, { title: input.title, steps: input.steps.length });
    return rdto(r);
  });
}
