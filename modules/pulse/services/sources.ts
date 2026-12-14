/**
 * Lets each Pulse area contribute to the shared inbox without importing the others.
 * An area calls `registerNoteSource` (notifications, worked out when asked) and/or `registerTaskSource`
 * (the "needs you" list) when its module loads. The respond area serves them.
 */
export interface Viewer {
  constituentId: string;
  roles: string[];
}
export interface PulseNote {
  id: string;
  at: string;
  title: string;
  body: string | null;
  href: string | null;
  tone: "good" | "warn" | "bad" | "info";
}
export interface PulseTaskItem {
  id: string;
  title: string;
  detail: string;
  href: string;
  at: string;
  kind: string;
}
type NoteSource = (v: Viewer, since: Date) => Promise<PulseNote[]>;
type TaskSource = (v: Viewer) => Promise<PulseTaskItem[]>;
const noteSources = new Map<string, NoteSource>();
const taskSources = new Map<string, TaskSource>();
/** Keyed, so loading a module twice (tests, hot reload) doesn't double-register. */
export const registerNoteSource = (key: string, fn: NoteSource) => void noteSources.set(key, fn);
export const registerTaskSource = (key: string, fn: TaskSource) => void taskSources.set(key, fn);
export async function collectNotes(v: Viewer, since: Date): Promise<PulseNote[]> {
  return (await Promise.all([...noteSources.values()].map((fn) => fn(v, since)))).flat().sort((a, b) => b.at.localeCompare(a.at));
}
export async function collectTasks(v: Viewer): Promise<PulseTaskItem[]> {
  return (await Promise.all([...taskSources.values()].map((fn) => fn(v)))).flat().sort((a, b) => b.at.localeCompare(a.at));
}
