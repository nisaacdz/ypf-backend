/**
 * Messages kept for people. `notifyPerson` and `notifyRole` are what every Pulse area calls to tell someone something
 * ("the SMS credit is low", "a rule change needs you"). They are stored, so they stay until read; the inbox also shows
 * what each area works out when asked (see ../sources.ts). Repeating the same `dedupeKey` for the same person does nothing.
 */
import { and, desc, eq, gte } from "drizzle-orm";
import dbClient from "@/configs/db";
import { activeRoleHolders, type DbOrTx } from "@/modules/core/public";
import { PulseNotifications } from "../../db/schema";
import { registerNoteSource } from "../sources";

export interface NoteInput {
  title: string;
  body?: string | null;
  /** An app path such as /incidents/…; anything else is dropped. */
  href?: string | null;
  tone?: "good" | "warn" | "bad" | "info";
  kind?: string;
  dedupeKey?: string;
}

const safeHref = (h?: string | null) => (h && /^\/[^/\\]/.test(h) ? h.slice(0, 300) : h === "/" ? "/" : null);

export async function notifyPerson(to: string | null | undefined, n: NoteInput, db: DbOrTx = dbClient.db): Promise<boolean> {
  if (!to) return false;
  const rows = await db
    .insert(PulseNotifications)
    .values({
      constituentId: to,
      title: n.title.slice(0, 200),
      body: n.body?.slice(0, 600) ?? null,
      href: safeHref(n.href),
      tone: n.tone ?? "info",
      kind: n.kind ?? "notice",
      dedupeKey: n.dedupeKey ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: PulseNotifications.id });
  return rows.length > 0;
}

/** Everyone who holds the role right now, except one person (usually the one who caused it). Returns how many were told. */
export async function notifyRole(role: string, n: NoteInput, except?: string, db: DbOrTx = dbClient.db): Promise<number> {
  const holders = (await activeRoleHolders(role, db)).filter((id) => id !== except);
  let told = 0;
  for (const id of holders) if (await notifyPerson(id, n, db)) told++;
  return told;
}

registerNoteSource("stored", async (v, since) => {
  const rows = await dbClient.db
    .select()
    .from(PulseNotifications)
    .where(and(eq(PulseNotifications.constituentId, v.constituentId), gte(PulseNotifications.at, since)))
    .orderBy(desc(PulseNotifications.at))
    .limit(200);
  return rows.map((r) => ({ id: `n-${r.id}`, at: r.at.toISOString(), title: r.title, body: r.body, href: r.href, tone: r.tone as "good" | "warn" | "bad" | "info" }));
});
