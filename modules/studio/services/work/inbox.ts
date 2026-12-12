/** The inbox: notifications (with read state and "tell me when" choices), the needs-you list, and the audit trail. */
import { and, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { moduleAuditEvents, verifyAuditChain } from "@/modules/core/public";
import { StudioNotificationReads, StudioNotifyPrefs } from "../../db/schema";
import { collectNotes, collectTasks, type StudioNote } from "../sources";
import { studioRolesOf, type Viewer } from "./access";
import { namesOf } from "./people";
import "./notes";

export type NotifyPrefs = Record<string, { inApp: boolean; email: boolean }>;
const DAY = 86_400_000;
const sourceViewer = (v: Viewer) => ({ constituentId: v.constituentId, roles: studioRolesOf(v.subject) });

/** Which "tell me when" setting a note belongs to. Consent withdrawals and takedowns always go through. */
export function notifyKind(n: { title: string; href?: string | null }): string | null {
  const t = n.title.toLowerCase();
  if (t.includes("withdrawn") || t.includes("take down") || t.includes("taken down")) return null;
  if (n.href?.startsWith("/review/") && (t.startsWith("to review") || t.includes("review again") || t.includes("second approval") || t.includes("sensitive post"))) return "review";
  if (n.href?.startsWith("/review/")) return "decisions";
  if (n.href?.startsWith("/requests/") || t.includes("request")) return "requests";
  if (t.includes("render") || t.includes("export")) return "renders";
  return null;
}

export async function getPrefs(constituentId: string): Promise<NotifyPrefs> {
  const [row] = await dbClient.db.select({ prefs: StudioNotifyPrefs.prefs }).from(StudioNotifyPrefs).where(eq(StudioNotifyPrefs.constituentId, constituentId));
  return row?.prefs ?? {};
}

export async function setPrefs(constituentId: string, prefs: NotifyPrefs): Promise<void> {
  await dbClient.db
    .insert(StudioNotifyPrefs)
    .values({ constituentId, prefs })
    .onConflictDoUpdate({ target: StudioNotifyPrefs.constituentId, set: { prefs, updatedAt: new Date() } });
}

async function currentNotes(v: Viewer): Promise<StudioNote[]> {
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
            .select({ key: StudioNotificationReads.key })
            .from(StudioNotificationReads)
            .where(and(eq(StudioNotificationReads.constituentId, v.constituentId), inArray(StudioNotificationReads.key, notes.map((n) => n.id))))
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
    .insert(StudioNotificationReads)
    .values([...new Set(keys)].slice(0, 500).map((key) => ({ constituentId: v.constituentId, key })))
    .onConflictDoNothing();
}

export const listTasks = (v: Viewer) => collectTasks(sourceViewer(v));

/** Studio's audit trail, newest first, in the shape the audit screen shows. */
export async function studioAudit(limit = 500) {
  const rows = await moduleAuditEvents("studio", limit);
  const [names, chain] = await Promise.all([namesOf(rows.map((r) => r.actorId)), verifyAuditChain()]);
  return {
    intact: chain.ok,
    names,
    events: rows.map((e) => {
      const meta = (e.metadata ?? {}) as { target?: string; detail?: string | null };
      return {
        id: e.id,
        at: e.occurredAt.toISOString(),
        actor: e.actorId ?? "system",
        action: e.action.startsWith("studio.") ? e.action : `studio.${e.action}`,
        target: meta.target ?? e.resourceType ?? "",
        detail: meta.detail ?? null,
        reason: e.reason,
        hash: e.hash ?? "",
      };
    }),
  };
}
