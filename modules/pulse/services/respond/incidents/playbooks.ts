/** Playbooks: step lists kept in the database (seeded with the starting set), suggested by alert kind and run inside an incident as tasks. */
import { asc, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { PulsePlaybooks } from "../../../db/schema";
import { auditPulse, namesOf, notFound, type Caller } from "../access";
import { DEFAULT_PLAYBOOKS, type PlaybookStep } from "./playbookDefaults";

export type Playbook = typeof PulsePlaybooks.$inferSelect;
let seeded = false;

/** Adds the starting playbooks that don't exist yet. Edited ones are never touched. */
export async function ensurePlaybooks(): Promise<void> {
  if (seeded) return;
  await dbClient.db.insert(PulsePlaybooks).values(DEFAULT_PLAYBOOKS.map((p) => ({ key: p.key, title: p.title, description: p.description, alertKinds: p.alertKinds, steps: p.steps }))).onConflictDoNothing();
  seeded = true;
}
/** For tests that wipe the table. */
export const forgetSeeded = (): void => void (seeded = false);

export async function listPlaybooks() {
  await ensurePlaybooks();
  const rows = await dbClient.db.select().from(PulsePlaybooks).orderBy(asc(PulsePlaybooks.title));
  const names = await namesOf(rows.map((r) => r.updatedBy));
  return rows.map((r) => ({ key: r.key, title: r.title, description: r.description, alertKinds: r.alertKinds, steps: r.steps, version: r.version, updatedBy: r.updatedBy ? (names[r.updatedBy] ?? "Someone") : null, updatedAt: r.updatedAt.toISOString() }));
}

export async function getPlaybook(key: string): Promise<Playbook> {
  await ensurePlaybooks();
  const [row] = await dbClient.db.select().from(PulsePlaybooks).where(eq(PulsePlaybooks.key, key));
  if (!row) throw notFound("Playbook");
  return row;
}

export interface PlaybookInput { title: string; description: string; alertKinds: string[]; steps: PlaybookStep[] }

export async function savePlaybook(c: Caller, key: string, input: PlaybookInput) {
  await ensurePlaybooks();
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(key)) throw new ApiError("Use lower-case letters, numbers and dashes in the key.", 400);
  await dbClient.db.transaction(async (tx) => {
    const [before] = await tx.select().from(PulsePlaybooks).where(eq(PulsePlaybooks.key, key));
    await tx
      .insert(PulsePlaybooks)
      .values({ key, ...input, updatedBy: c.constituentId })
      .onConflictDoUpdate({ target: PulsePlaybooks.key, set: { ...input, version: (before?.version ?? 0) + 1, updatedBy: c.constituentId, updatedAt: new Date() } });
    await auditPulse(tx, c, before ? "playbook.updated" : "playbook.created", { type: "playbook", id: key }, { target: input.title, detail: `${input.steps.length} steps`, before: before ? { steps: before.steps.length, title: before.title } : undefined });
  });
}

/** Playbooks suggested for the kinds of alerts linked to an incident. */
export async function suggestFor(kinds: string[]) {
  if (!kinds.length) return [];
  return (await listPlaybooks()).filter((p) => p.alertKinds.some((k) => kinds.includes(k))).map((p) => ({ key: p.key, title: p.title }));
}
