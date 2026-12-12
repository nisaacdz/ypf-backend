/**
 * What the assistant can look up, in the person's own scope: the library's counts and status, requests, and posts
 * and the calendar. Read-only. Nothing from consent evidence, guardians or children's details is ever returned
 * (and the registry strips those keys again before a model sees them), and photos that may show young people are
 * listed without their titles.
 *
 * `propose_plan` is the one tool that makes a card: a content plan the person can add to the Requests board or have
 * drafted, with buttons handled in plan.ts. It writes nothing itself.
 */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import type { AiTool } from "@/modules/core/public";
import { registerAssistantTools, type AnswerExtras, type AssistantViewer } from "../ai/tools";
import { readerFor, type Reader } from "../publishing/access";
import { listPosts } from "../publishing/posts";
import { listRequests } from "../work/requests";
import { viewerFor } from "../work/access";
import { librarySummary, scopeOf } from "./media";

type Tool = AiTool<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const DAY = 86_400_000;
const todayIso = () => new Date().toISOString().slice(0, 10);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const readerOrNull = async (id: string): Promise<Reader | null> => {
  try {
    return readerFor(await viewerFor(id));
  } catch (e) {
    if (e instanceof ApiError && e.statusCode === 403) return null;
    throw e;
  }
};

const FORMAT: Record<string, string> = { post: "ig_post", story: "ig_story", video: "ig_story", flyer: "a4" };
export const PlanInput = z.object({
  topic: z.string().trim().max(80).nullable().optional(),
  items: z
    .array(
      z.object({
        type: z.enum(["post", "story", "video", "flyer"]),
        title: z.string().trim().min(3).max(80),
        idea: z.string().trim().min(5).max(300),
        date: z.iso.date().describe("The day it goes out, YYYY-MM-DD, today or later"),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("09:00"),
        channels: z.array(z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"])).min(1).max(4),
      }),
    )
    .min(1)
    .max(12),
});

function tools(viewer: AssistantViewer, out: AnswerExtras): Tool[] {
  return [
    {
      name: "library_status",
      description: "How many photos, videos and graphics are in the media library the person can see, and how many are cleared to post (consent status counts only; never who is in them or any consent paperwork).",
      input: z.object({ kind: z.enum(["photo", "video", "graphic"]).optional(), consent: z.enum(["clear", "needs_blur", "needs_consent", "not_for_publication"]).optional() }),
      async run(input: { kind?: "photo" | "video" | "graphic"; consent?: string }) {
        const s = await librarySummary(await scopeOf(viewer.constituentId), input);
        if (!s) return { available: false, note: "This person has no access to the media library." };
        out.rows.push(["Items you can see", String(s.total)], ["Cleared to post", String(s.byConsent.clear ?? 0)], ["Need consent", String(s.byConsent.needs_consent ?? 0)], ["Need blurring", String(s.byConsent.needs_blur ?? 0)], ["Not for publication", String(s.byConsent.not_for_publication ?? 0)]);
        out.links.push({ label: "Library", href: "/library" }, { label: "Needs consent", href: "/library?consent=needs_consent" });
        return s;
      },
    },
    {
      name: "requests_status",
      description: "Media requests the person can see: how many are in each stage, which are theirs, and the next ones due.",
      input: z.object({ mineOnly: z.boolean().optional() }),
      async run(input: { mineOnly?: boolean }) {
        const board = await listRequests(await viewerFor(viewer.constituentId));
        const rows = input.mineOnly ? board.rows.filter((r) => r.requesterId === viewer.constituentId || r.assigneeId === viewer.constituentId) : board.rows;
        const byStatus: Record<string, number> = {};
        for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
        const open = rows.filter((r) => ["todo", "doing", "review"].includes(r.status)).sort((a, b) => a.deadline.localeCompare(b.deadline)).slice(0, 8);
        out.rows.push(["Requests", String(rows.length)], ["To do", String(byStatus.todo ?? 0)], ["Doing", String(byStatus.doing ?? 0)], ["In review", String(byStatus.review ?? 0)]);
        out.links.push({ label: "Requests", href: "/requests" });
        return { total: rows.length, byStatus, nextDue: open.map((r) => ({ id: r.id, title: r.title, type: r.type, status: r.status, due: r.deadline, yours: r.requesterId === viewer.constituentId || r.assigneeId === viewer.constituentId, link: `/requests/${r.id}` })) };
      },
    },
    {
      name: "posts_status",
      description: "Posts the person can see and the calendar: counts by stage, and what is scheduled or published in the days around today.",
      input: z.object({ daysAhead: z.number().int().min(1).max(60).default(14), daysBack: z.number().int().min(0).max(60).default(7) }),
      async run(input: { daysAhead: number; daysBack: number }) {
        const reader = await readerOrNull(viewer.constituentId);
        if (!reader) return { available: false, note: "This person has no access to publishing." };
        const now = Date.now();
        const { rows } = await listPosts(reader, { from: new Date(now - input.daysBack * DAY), to: new Date(now + input.daysAhead * DAY) });
        const byStatus: Record<string, number> = {};
        for (const p of rows) byStatus[p.status] = (byStatus[p.status] ?? 0) + 1;
        const when = (p: (typeof rows)[number]) => p.scheduledAt ?? p.channels.find((c) => c.publishedAt)?.publishedAt ?? p.createdAt;
        const list = rows.filter((p) => ["scheduled", "approved", "in_review", "published"].includes(p.status)).sort((a, b) => when(a).localeCompare(when(b))).slice(0, 10);
        out.rows.push(["Posts in this window", String(rows.length)], ["Scheduled", String(byStatus.scheduled ?? 0)], ["In review", String(byStatus.in_review ?? 0)], ["Published", String(byStatus.published ?? 0)]);
        out.links.push({ label: "Calendar", href: "/calendar" }, { label: "To review", href: "/review" });
        return { total: rows.length, byStatus, posts: list.map((p) => ({ id: p.id, title: clip(p.title, 80), status: p.status, when: when(p), channels: p.channels.map((c) => c.platform), link: `/review/${p.id}` })) };
      },
    },
    {
      name: "propose_plan",
      description: "Lay out a content plan (a few posts, stories, flyers or videos with a day and channels each) as a card the person can add to the Requests board or have drafted. Use it when asked for a plan or a calendar of ideas. It changes nothing by itself. Use only real dates from today onward and never a child's name.",
      input: PlanInput,
      async run(input: z.infer<typeof PlanInput>) {
        const today = todayIso();
        const items = input.items.filter((i) => i.date >= today).map((i, n) => ({ id: `pl-${n + 1}`, date: i.date, time: i.time, channels: i.channels, type: i.type, title: i.title, idea: i.idea, format: FORMAT[i.type] }));
        if (!items.length) throw new ApiError("Every date in the plan is in the past. Give dates from today onward.", 422, "PLAN_DATES");
        out.cards.push({ kind: "plan", items, added: [], drafted: [], topic: input.topic ?? null });
        out.followUps.push("Add these to the Requests board", "Draft the designs");
        return { planned: items.length, firstDate: items[0].date };
      },
    },
  ];
}

registerAssistantTools("assist", tools);
