/**
 * The Studio home page: one answer assembled from every area.
 *
 * CONTRACT. An area contributes by calling `registerDashboardPart(key, fn)` when its module loads. `fn(viewer)`
 * returns the parts of the dashboard it owns, already limited to what that viewer may see:
 *
 *   Publishing   upcoming   scheduled posts due in the next 7 days, soonest first (Post[])
 *                inReview   how many posts are waiting for review (number)
 *                published30  channels published in the last 30 days (number)
 *   Library      recent     the newest media the viewer may see (Asset[], up to 8)
 *                needsConsent  media that can't be published yet (number)
 *   AI budget    ai         { spent, cap, mine, perUser }: GHS amounts as strings with two decimals
 *
 * Work owns `myRequests` (open requests assigned to the viewer). An area that hasn't registered, or whose part
 * fails, leaves its numbers at zero and its lists empty: the dashboard never invents data and never fails
 * because one area did.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioDesignRequests } from "../db/schema";
import type { Viewer } from "./work/access";
import { hydrate, type DesignRequestDto } from "./work/requestDto";

export interface DashboardData {
  upcoming: unknown[];
  inReview: number;
  recent: unknown[];
  published30: number;
  needsConsent: number;
  ai: { spent: string; cap: string; mine: string; perUser: string };
  myRequests: DesignRequestDto[];
}

type Part = Partial<Omit<DashboardData, "myRequests">>;
type PartFn = (viewer: Viewer) => Promise<Part>;

const parts = new Map<string, PartFn>();
/** Keyed, so loading a module twice (tests, hot reload) doesn't double-register. */
export const registerDashboardPart = (key: string, fn: PartFn) => void parts.set(key, fn);

const EMPTY: Omit<DashboardData, "myRequests"> = {
  upcoming: [],
  inReview: 0,
  recent: [],
  published30: 0,
  needsConsent: 0,
  ai: { spent: "0.00", cap: "0.00", mine: "0.00", perUser: "0.00" },
};

export async function dashboard(v: Viewer): Promise<{ data: DashboardData; names: Record<string, string> }> {
  const settled = await Promise.allSettled([...parts.values()].map((fn) => fn(v)));
  const merged: Omit<DashboardData, "myRequests"> = { ...EMPTY };
  for (const s of settled) {
    if (s.status === "fulfilled") Object.assign(merged, s.value);
    else console.error("[studio] a dashboard part failed", s.reason instanceof Error ? s.reason.message : s.reason);
  }
  const mine = await dbClient.db
    .select()
    .from(StudioDesignRequests)
    .where(and(eq(StudioDesignRequests.assigneeId, v.constituentId), inArray(StudioDesignRequests.status, ["todo", "doing", "review"])))
    .orderBy(desc(StudioDesignRequests.createdAt))
    .limit(50);
  const { rows, names } = await hydrate(mine);
  return { data: { ...merged, myRequests: rows }, names };
}
