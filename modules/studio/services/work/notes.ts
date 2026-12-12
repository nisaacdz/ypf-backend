/**
 * Notifications and the "needs you" list that come from media requests, worked out from the request's history
 * and comments when asked (never out of date; nothing has to remember to send them), then registered with
 * services/sources.ts so the inbox serves them next to the other areas'.
 *
 *   comms lead   a new request (urgent ones marked)
 *   requester    it was assigned, work started on it, it moved (ready to check, done), it was declined, a comment
 *   assignee     it was given to you, the brief changed, it was cancelled, a comment
 */
import { and, desc, eq, gte, inArray, isNull, ne, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioDesignRequests, StudioRequestComments, StudioRequestHistory } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { registerNoteSource, registerTaskSource, type StudioNote, type StudioTaskItem } from "../sources";
import { namesOf } from "./people";

const href = (id: string) => `/requests/${id}`;

async function requestNotes(v: { constituentId: string; roles: string[] }, since: Date): Promise<StudioNote[]> {
  const me = v.constituentId;
  const lead = v.roles.includes(StudioRoles.COMMS_LEAD);
  const db = dbClient.db;
  const mine = or(eq(StudioDesignRequests.requesterId, me), eq(StudioDesignRequests.assigneeId, me));
  const [events, comments] = await Promise.all([
    db
      .select({ h: StudioRequestHistory, r: StudioDesignRequests })
      .from(StudioRequestHistory)
      .innerJoin(StudioDesignRequests, eq(StudioDesignRequests.id, StudioRequestHistory.requestId))
      .where(and(gte(StudioRequestHistory.at, since), or(mine, eq(StudioRequestHistory.subjectId, me), lead ? eq(StudioRequestHistory.kind, "created") : undefined)))
      .orderBy(desc(StudioRequestHistory.at))
      .limit(200),
    db
      .select({ c: StudioRequestComments, r: StudioDesignRequests })
      .from(StudioRequestComments)
      .innerJoin(StudioDesignRequests, eq(StudioDesignRequests.id, StudioRequestComments.requestId))
      .where(
        and(
          gte(StudioRequestComments.createdAt, since),
          ne(StudioRequestComments.authorId, me),
          or(mine, lead ? and(isNull(StudioDesignRequests.assigneeId), eq(StudioRequestComments.authorId, StudioDesignRequests.requesterId)) : undefined),
        ),
      )
      .orderBy(desc(StudioRequestComments.createdAt))
      .limit(200),
  ]);
  const names = await namesOf([...events.flatMap((e) => [e.h.byId, e.h.subjectId, e.r.requesterId]), ...comments.map((c) => c.c.authorId)]);
  const notes: StudioNote[] = [];
  for (const { h, r } of events) {
    if (h.byId === me) continue;
    const at = h.at.toISOString();
    const by = h.byId ? (names[h.byId] ?? "Someone") : "Studio";
    const note = (n: Omit<StudioNote, "id" | "at" | "href">) => notes.push({ id: `rq:${h.id}`, at, href: href(r.id), ...n });
    const requester = r.requesterId === me;
    if (h.kind === "created" && lead) note({ title: `${r.priority === "urgent" ? "URGENT request" : "New request"}: ${r.title}`, body: `From ${names[r.requesterId] ?? "someone"} · due ${r.deadline}`, tone: r.priority === "urgent" ? "warn" : "info" });
    else if (h.kind === "assigned" && h.subjectId === me) note({ title: `New for you: ${r.title}`, body: `Due ${r.deadline}`, tone: "info" });
    else if (h.kind === "assigned" && requester) note({ title: `Assigned: ${r.title}`, body: `${names[h.subjectId ?? ""] ?? "A designer"} is working on it`, tone: "info" });
    else if (h.kind === "status" && requester) {
      const ready = h.text === "Ready for your review", done = h.text === "Done";
      note({ title: `${ready ? "Ready for you to check" : done ? "Done" : "Update"}: ${r.title}`, body: h.text, tone: done ? "good" : "info" });
    } else if (h.kind === "linked" && requester) note({ title: `Work started: ${r.title}`, body: `${by} is making it`, tone: "info" });
    else if (h.kind === "declined" && requester) note({ title: `Request declined: ${r.title}`, body: h.text.replace(/^Declined: /, ""), tone: "warn" });
    else if (h.kind === "updated" && r.assigneeId === me) note({ title: `Brief changed: ${r.title}`, body: null, tone: "info" });
    else if (h.kind === "cancelled" && r.assigneeId === me) note({ title: `Cancelled: ${r.title}`, body: h.text.replace(/^Cancelled:? ?/, "") || null, tone: "warn" });
  }
  for (const { c, r } of comments) notes.push({ id: `rqc:${c.id}`, at: c.createdAt.toISOString(), title: `Comment on ${r.title}`, body: c.text, href: href(r.id), tone: "info" });
  return notes;
}

/** Open requests that are yours to make, and (for the comms lead) the ones nobody has been given. */
async function requestTasks(v: { constituentId: string; roles: string[] }): Promise<StudioTaskItem[]> {
  const db = dbClient.db;
  const open = inArray(StudioDesignRequests.status, ["todo", "doing", "review"]);
  const mine = await db.select().from(StudioDesignRequests).where(and(eq(StudioDesignRequests.assigneeId, v.constituentId), open));
  const out: StudioTaskItem[] = mine.map((r) => ({ id: `rq-${r.id}`, kind: "REQUEST", title: r.title, detail: `Due ${r.deadline}`, href: "/requests", at: r.deadline }));
  if (v.roles.includes(StudioRoles.COMMS_LEAD)) {
    const unassigned = await db.select().from(StudioDesignRequests).where(and(isNull(StudioDesignRequests.assigneeId), eq(StudioDesignRequests.status, "todo")));
    const names = await namesOf(unassigned.map((r) => r.requesterId));
    out.push(...unassigned.map((r): StudioTaskItem => ({ id: `as-${r.id}`, kind: "REQUEST", title: `Assign: ${r.title}`, detail: `From ${names[r.requesterId] ?? "someone"}`, href: "/requests", at: r.deadline })));
  }
  return out;
}

registerNoteSource("work.requests", requestNotes);
registerTaskSource("work.requests", requestTasks);
