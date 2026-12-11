/**
 * UMS events as Studio sees them: read-only, straight from the UMS tables. Studio rows keep
 * only ids. An event's chapter is its own, or its project's.
 */
import { and, desc, eq, gte, inArray, lte, ne, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Events, Projects } from "@/db/schema/activities";
import { Chapters } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import type { Access } from "./access";

export interface StudioEvent {
  id: string;
  name: string;
  date: string;
  place: string;
  chapter: string;
  programme: string;
}
export interface EventRef {
  id: string;
  name: string;
  place: string;
  chapterId: string | null;
  projectId: string | null;
  start: Date;
}

const chapterOf = sql<string | null>`coalesce(${Events.chapterId}, ${Projects.chapterId})`;

/** Events from the last 18 months to 6 months ahead, newest first, limited to the viewer's chapters and projects. */
export async function listEvents(access: Access): Promise<StudioEvent[]> {
  const since = new Date(Date.now() - 548 * 86_400_000);
  const until = new Date(Date.now() + 183 * 86_400_000);
  const conds: (SQL | undefined)[] = [gte(Events.scheduledStart, since), lte(Events.scheduledStart, until), ne(Events.status, "CANCELLED")];
  if (!access.global) {
    const scoped: SQL[] = [];
    if (access.chapters.length) scoped.push(inArray(chapterOf, access.chapters));
    if (access.projects.length) scoped.push(inArray(Events.projectId, access.projects));
    conds.push(scoped.length ? or(...scoped) : sql`false`);
  }
  const rows = await dbClient.db
    .select({ id: Events.id, name: Events.name, start: Events.scheduledStart, place: Events.location, chapter: Chapters.name, programme: Projects.title })
    .from(Events)
    .leftJoin(Projects, eq(Events.projectId, Projects.id))
    .leftJoin(Chapters, eq(Chapters.id, chapterOf))
    .where(and(...conds))
    .orderBy(desc(Events.scheduledStart))
    .limit(300);
  return rows.map((r) => ({ id: r.id, name: r.name, date: r.start.toISOString(), place: r.place ?? "", chapter: r.chapter ?? "", programme: r.programme ?? "" }));
}

/** One event with the ids Studio files media under. */
export async function eventRef(id: string): Promise<EventRef | null> {
  const [r] = await dbClient.db
    .select({ id: Events.id, name: Events.name, place: Events.location, start: Events.scheduledStart, projectId: Events.projectId, chapterId: chapterOf })
    .from(Events)
    .leftJoin(Projects, eq(Events.projectId, Projects.id))
    .where(eq(Events.id, id))
    .limit(1);
  return r ? { id: r.id, name: r.name, place: r.place ?? "", chapterId: r.chapterId, projectId: r.projectId, start: r.start } : null;
}

/** The event, or a clear error when it doesn't exist or is outside what the viewer may reach. */
export async function eventFor(access: Access, id: string): Promise<EventRef> {
  const ev = await eventRef(id);
  if (!ev) throw new ApiError("That event isn't in the UMS.", 404);
  if (!access.global && !((ev.chapterId && access.chapters.includes(ev.chapterId)) || (ev.projectId && access.projects.includes(ev.projectId)))) {
    throw new ApiError("That event is outside your chapter or project.", 403);
  }
  return ev;
}

export async function eventNames(ids: string[]): Promise<Map<string, StudioEvent>> {
  if (!ids.length) return new Map();
  const rows = await dbClient.db
    .select({ id: Events.id, name: Events.name, start: Events.scheduledStart, place: Events.location, chapter: Chapters.name, programme: Projects.title })
    .from(Events)
    .leftJoin(Projects, eq(Events.projectId, Projects.id))
    .leftJoin(Chapters, eq(Chapters.id, chapterOf))
    .where(inArray(Events.id, ids));
  return new Map(rows.map((r) => [r.id, { id: r.id, name: r.name, date: r.start.toISOString(), place: r.place ?? "", chapter: r.chapter ?? "", programme: r.programme ?? "" }]));
}

export async function chapterNames(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await dbClient.db.select({ id: Chapters.id, name: Chapters.name }).from(Chapters).where(inArray(Chapters.id, ids));
  return new Map(rows.map((r) => [r.id, r.name]));
}
