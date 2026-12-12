/** A notification when a server render you asked for finishes or fails. */
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioRenderJobs } from "../../db/schema";
import { registerNoteSource } from "../sources";

let registered = false;
export function registerVideoSources(): void {
  if (registered) return;
  registered = true;
  registerNoteSource("video-renders", async (v, since) => {
    const rows = await dbClient.db
      .select()
      .from(StudioRenderJobs)
      .where(and(eq(StudioRenderJobs.requestedBy, v.constituentId), inArray(StudioRenderJobs.status, ["done", "failed"]), gte(StudioRenderJobs.finishedAt, since)))
      .orderBy(desc(StudioRenderJobs.finishedAt))
      .limit(30);
    return rows.map((r) => ({
      id: `render-${r.id}`,
      at: (r.finishedAt ?? r.createdAt).toISOString(),
      title: r.status === "done" ? `${r.title} is ready (${r.aspect})` : `${r.title} couldn't be rendered (${r.aspect})`,
      body: r.status === "done" ? (r.notes.length ? `${r.notes.length} thing${r.notes.length === 1 ? "" : "s"} were approximated; see the video's Export tab.` : null) : r.error,
      href: `/videos/${r.videoId}`,
      tone: r.status === "done" ? ("good" as const) : ("bad" as const),
    }));
  });
}
