/**
 * Read-only look into the UMS for Studio: events, chapters and projects. Studio tables keep ids only.
 */
import { and, eq, ilike, inArray, isNull, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Chapters } from "@/db/schema/core";
import { Events, Projects } from "@/db/schema/activities";
import { ApiError } from "@/shared/types";

export interface UmsEvent {
  id: string;
  name: string;
  date: string;
  place: string;
  chapter: string;
  programme: string;
  chapterId: string | null;
  projectId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function eventsByIds(ids: string[]): Promise<Map<string, UmsEvent>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await dbClient.db
    .select({
      id: Events.id,
      name: Events.name,
      start: Events.scheduledStart,
      place: Events.location,
      chapterId: Events.chapterId,
      projectId: Events.projectId,
      chapter: Chapters.name,
      project: Projects.title,
    })
    .from(Events)
    .leftJoin(Chapters, eq(Chapters.id, Events.chapterId))
    .leftJoin(Projects, eq(Projects.id, Events.projectId))
    .where(inArray(Events.id, unique));
  return new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        date: r.start.toISOString().slice(0, 10),
        place: r.place ?? "",
        chapter: r.chapter ?? "",
        programme: r.project ?? "",
        chapterId: r.chapterId,
        projectId: r.projectId,
      },
    ]),
  );
}

/** The event must exist in the UMS; returns it so the caller can check scope. */
export async function requireEvent(id: string): Promise<UmsEvent> {
  const found = (await eventsByIds([id])).get(id);
  if (!found) throw new ApiError("That event isn't in the UMS", 422, "EVENT_NOT_FOUND");
  return found;
}

/** Events in some chapters or projects (to show a volunteer their scope's requests). */
export async function eventIdsInScope(chapters: string[], projects: string[]): Promise<string[]> {
  const parts = [chapters.length ? inArray(Events.chapterId, chapters) : undefined, projects.length ? inArray(Events.projectId, projects) : undefined].filter((x) => !!x);
  if (!parts.length) return [];
  const rows = await dbClient.db.select({ id: Events.id }).from(Events).where(or(...parts));
  return rows.map((r) => r.id);
}

export async function chapterNames(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = await dbClient.db.select({ id: Chapters.id, name: Chapters.name }).from(Chapters).where(inArray(Chapters.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function projectTitles(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = await dbClient.db.select({ id: Projects.id, title: Projects.title }).from(Projects).where(inArray(Projects.id, unique));
  return new Map(rows.map((r) => [r.id, r.title]));
}

/** The UMS chapters that are still active (not archived), by name: what the screens offer in a chapter picker. */
export async function activeChapters(): Promise<{ id: string; name: string }[]> {
  return dbClient.db.select({ id: Chapters.id, name: Chapters.name }).from(Chapters).where(isNull(Chapters.archivedAt)).orderBy(Chapters.name);
}

/** A chapter by id or by name ("Cape Coast" matches "YPF Cape Coast" when it is the only match). */
export async function resolveChapter(ref: string): Promise<{ id: string; name: string }> {
  const q = ref.trim();
  if (UUID.test(q)) {
    const [c] = await dbClient.db.select({ id: Chapters.id, name: Chapters.name }).from(Chapters).where(and(eq(Chapters.id, q), isNull(Chapters.archivedAt)));
    if (c) return c;
  } else {
    const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const rows = await dbClient.db.select({ id: Chapters.id, name: Chapters.name }).from(Chapters).where(and(ilike(Chapters.name, like), isNull(Chapters.archivedAt))).limit(5);
    const exact = rows.filter((r) => r.name.toLowerCase() === q.toLowerCase());
    if (exact.length === 1) return exact[0];
    if (rows.length === 1) return rows[0];
    if (rows.length > 1) throw new ApiError(`More than one chapter matches "${q}". Use the full chapter name.`, 422, "CHAPTER_AMBIGUOUS");
  }
  throw new ApiError(`There's no chapter called "${q}" in the UMS`, 422, "CHAPTER_NOT_FOUND");
}

export async function resolveProject(id: string): Promise<{ id: string; title: string }> {
  if (!UUID.test(id)) throw new ApiError("Choose a project from the UMS", 422, "PROJECT_NOT_FOUND");
  const [p] = await dbClient.db.select({ id: Projects.id, title: Projects.title }).from(Projects).where(eq(Projects.id, id));
  if (!p) throw new ApiError("That project isn't in the UMS", 422, "PROJECT_NOT_FOUND");
  return p;
}
