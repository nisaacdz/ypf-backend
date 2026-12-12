/**
 * Lets each Studio area contribute to the shared inbox without importing the others.
 *
 * An area calls `registerNoteSource` (notifications, worked out when asked, like People)
 * and/or `registerTaskSource` (the "needs you" list and dashboard) when its module loads.
 * The work area serves them at GET /studio/notifications and /studio/tasks.
 */
export interface Viewer {
  constituentId: string;
  roles: string[];
}

export interface StudioNote {
  id: string;
  at: string;
  title: string;
  body: string | null;
  href: string | null;
  tone: "good" | "warn" | "bad" | "info";
}

export interface StudioTaskItem {
  id: string;
  kind: "REVIEW" | "REQUEST" | "CONSENT" | "CHANGES" | "TAKEDOWN" | "BRAND";
  title: string;
  detail: string;
  href: string;
  at: string;
}

type NoteSource = (v: Viewer, since: Date) => Promise<StudioNote[]>;
type TaskSource = (v: Viewer) => Promise<StudioTaskItem[]>;

const noteSources = new Map<string, NoteSource>();
const taskSources = new Map<string, TaskSource>();

/** Keyed, so loading a module twice (tests, hot reload) doesn't double-register. */
export const registerNoteSource = (key: string, fn: NoteSource) => void noteSources.set(key, fn);
export const registerTaskSource = (key: string, fn: TaskSource) => void taskSources.set(key, fn);

export async function collectNotes(v: Viewer, since: Date): Promise<StudioNote[]> {
  const all = await Promise.all([...noteSources.values()].map((fn) => fn(v, since)));
  return all.flat().sort((a, b) => b.at.localeCompare(a.at));
}

export async function collectTasks(v: Viewer): Promise<StudioTaskItem[]> {
  const all = await Promise.all([...taskSources.values()].map((fn) => fn(v)));
  return all.flat().sort((a, b) => b.at.localeCompare(a.at));
}
