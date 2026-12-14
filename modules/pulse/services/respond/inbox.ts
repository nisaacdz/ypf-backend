/** The inbox: notifications (with read state and "tell me when" choices) and the needs-you list. */
import { and, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseNotificationReads, PulseNotifyPrefs } from "../../db/schema";
import { collectNotes, collectTasks, type PulseNote } from "../sources";
import { pulseRolesOf, type Viewer } from "./access";
import "./notify";
import "./incidents/sources";
import "./summary/sources";

export type NotifyPrefs = Record<string, { inApp: boolean }>;
export const NOTIFY_KINDS = [
  { id: "incidents", label: "Incidents", hint: "Opened, handed to you, tasks given to you, reviews to write" },
  { id: "alerts", label: "Alerts", hint: "Outages, low credits, missed jobs and attacks" },
  { id: "findings", label: "Findings", hint: "Weaknesses assigned to you and deadlines" },
  { id: "digest", label: "Weekly digest", hint: "One short note each Monday morning" },
  { id: "reports", label: "Reports and summaries", hint: "Board summary to publish, weaknesses reported from outside" },
] as const;
const DAY = 86_400_000;
const sourceViewer = (v: Viewer) => ({ constituentId: v.constituentId, roles: pulseRolesOf(v.subject) });

/** Which "tell me when" setting a note belongs to, from where it points. Anything unmatched always goes through. */
export function notifyKind(n: Pick<PulseNote, "title" | "href">): string | null {
  const h = n.href ?? "";
  if (h.startsWith("/incidents")) return "incidents";
  if (h.startsWith("/alerts") || h.startsWith("/services") || h.startsWith("/credits") || h.startsWith("/jobs")) return "alerts";
  if (h.startsWith("/findings")) return "findings";
  if (h.startsWith("/summary") || h.startsWith("/disclosures")) return "reports";
  if (/^your week in pulse/i.test(n.title)) return "digest";
  return null;
}

export async function getPrefs(constituentId: string): Promise<NotifyPrefs> {
  const [row] = await dbClient.db.select({ prefs: PulseNotifyPrefs.prefs }).from(PulseNotifyPrefs).where(eq(PulseNotifyPrefs.constituentId, constituentId));
  return row?.prefs ?? {};
}
export async function setPrefs(constituentId: string, prefs: NotifyPrefs): Promise<void> {
  await dbClient.db
    .insert(PulseNotifyPrefs)
    .values({ constituentId, prefs })
    .onConflictDoUpdate({ target: PulseNotifyPrefs.constituentId, set: { prefs, updatedAt: new Date() } });
}

async function currentNotes(v: Viewer): Promise<PulseNote[]> {
  const [notes, prefs] = await Promise.all([collectNotes(sourceViewer(v), new Date(Date.now() - 30 * DAY)), getPrefs(v.constituentId)]);
  return notes.filter((n) => {
    const kind = notifyKind(n);
    return !kind || prefs[kind]?.inApp !== false;
  });
}

export async function listNotifications(v: Viewer) {
  const notes = (await currentNotes(v)).slice(0, 200);
  const read = notes.length
    ? new Set(
        (
          await dbClient.db
            .select({ key: PulseNotificationReads.key })
            .from(PulseNotificationReads)
            .where(and(eq(PulseNotificationReads.constituentId, v.constituentId), inArray(PulseNotificationReads.key, notes.map((n) => n.id))))
        ).map((r) => r.key),
      )
    : new Set<string>();
  return notes.map((n) => ({ ...n, to: v.constituentId, read: read.has(n.id) }));
}

/** Marks some (or all current) notifications read. */
export async function markRead(v: Viewer, ids?: string[]): Promise<void> {
  const keys = ids?.length ? ids : (await currentNotes(v)).map((n) => n.id);
  if (!keys.length) return;
  await dbClient.db
    .insert(PulseNotificationReads)
    .values([...new Set(keys)].slice(0, 500).map((key) => ({ constituentId: v.constituentId, key })))
    .onConflictDoNothing();
}

export const listTasks = (v: Viewer) => collectTasks(sourceViewer(v));
